import {
  ModuleResolutionKind,
  Node,
  Project,
  ScriptTarget,
  SyntaxKind,
  type SourceFile
} from "ts-morph";
import {
  evaluatePathFilter,
  isUnsafeRepoPath,
  normalizeRepoPath
} from "../diff/filter.js";
import type {
  AstCallRelation,
  AstContextConfig,
  AstContextResult,
  AstImportInfo,
  AstRelatedTestFile,
  AstSymbolSnippet
} from "./types.js";

const VIRTUAL_ROOT = "/repo";
const JS_TS_EXTENSION_REGEX = /\.(?:[cm]?[jt]sx?)$/i;
const DEFAULT_TEST_SUFFIXES = [".test", ".spec"];
const MAX_SNIPPET_LINES = 80;

function toVirtualPath(repoPath: string): string {
  return `${VIRTUAL_ROOT}/${normalizeRepoPath(repoPath)}`;
}

function fromVirtualPath(virtualPath: string): string {
  const normalized = virtualPath.replace(/\\/g, "/");
  if (normalized.startsWith(`${VIRTUAL_ROOT}/`)) {
    return normalized.slice(VIRTUAL_ROOT.length + 1);
  }
  return normalized.replace(/^\/+/, "");
}

function stripExtension(filePath: string): string {
  return filePath.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
}

function isTestFilePath(filePath: string): boolean {
  return /(?:^|\/)__tests__\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(filePath);
}

function clipCodeLines(text: string, maxLines = MAX_SNIPPET_LINES): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return text;
  }
  return `${lines.slice(0, maxLines).join("\n")}\n// ... (${lines.length - maxLines} more lines)`;
}

function overlapsChangedLines(
  startLine: number,
  endLine: number,
  changedLines: ReadonlySet<number>
): boolean {
  if (changedLines.size === 0) return false;
  for (const ln of changedLines) {
    if (ln >= startLine && ln <= endLine) {
      return true;
    }
  }
  return false;
}

function resolveRelativeImportFallback(
  fromRepoPath: string,
  specifier: string,
  loadedPaths: ReadonlySet<string>
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }

  const baseDirParts = normalizeRepoPath(fromRepoPath).split("/");
  baseDirParts.pop();

  for (const seg of specifier.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseDirParts.length === 0) return null;
      baseDirParts.pop();
    } else {
      baseDirParts.push(seg);
    }
  }

  const joined = baseDirParts.join("/");
  const candidates = [
    joined,
    joined.replace(/\.js$/, ".ts"),
    joined.replace(/\.jsx$/, ".tsx"),
    joined.replace(/\.mjs$/, ".mts"),
    joined.replace(/\.cjs$/, ".cts"),
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.js`,
    `${joined}.jsx`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.js`
  ];

  for (const candidate of candidates) {
    if (loadedPaths.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

function getEnclosingCallableName(node: Node): {
  name: string;
  startLine: number;
  endLine: number;
} {
  let current: Node | undefined = node.getParent();
  while (current) {
    if (Node.isFunctionDeclaration(current)) {
      return {
        name: current.getName() ?? "<anonymous>",
        startLine: current.getStartLineNumber(),
        endLine: current.getEndLineNumber()
      };
    }
    if (Node.isMethodDeclaration(current)) {
      const cls = current.getFirstAncestorByKind(SyntaxKind.ClassDeclaration);
      const prefix = cls?.getName() ? `${cls.getName()}.` : "";
      return {
        name: `${prefix}${current.getName()}`,
        startLine: current.getStartLineNumber(),
        endLine: current.getEndLineNumber()
      };
    }
    if (
      (Node.isArrowFunction(current) || Node.isFunctionExpression(current)) &&
      Node.isVariableDeclaration(current.getParent())
    ) {
      const varDecl = current.getParent();
      if (Node.isVariableDeclaration(varDecl)) {
        return {
          name: varDecl.getName(),
          startLine: varDecl.getStartLineNumber(),
          endLine: varDecl.getEndLineNumber()
        };
      }
    }
    current = current.getParent();
  }

  const sourceFile = node.getSourceFile();
  return {
    name: "<module>",
    startLine: node.getStartLineNumber(),
    endLine: node.getStartLineNumber()
  };
}

/**
 * Retrieve read-only TypeScript AST context for a changed file using `ts-morph`
 * over an in-memory virtual filesystem of supplied repository files.
 * Never executes repository code and never reads arbitrary host paths.
 */
export function retrieveAstContext(params: {
  targetFilePath: string;
  files: Readonly<Record<string, string>>;
  changedLines?: readonly number[] | undefined;
  config?: AstContextConfig | undefined;
}): AstContextResult {
  const targetRepoPath = normalizeRepoPath(params.targetFilePath);
  const changedSet = new Set(params.changedLines ?? []);
  const maxFiles = params.config?.maxFiles ?? 200;
  const maxFileBytes = params.config?.maxFileBytes ?? 256 * 1024;
  const maxRelations = params.config?.maxRelations ?? 20;
  const limitations: string[] = [];

  if (isUnsafeRepoPath(targetRepoPath).unsafe) {
    return {
      targetFilePath: targetRepoPath,
      analyzedFilesCount: 0,
      skippedFilesCount: 0,
      imports: [],
      unresolvedImports: [],
      exportedFunctions: [],
      functionDefinitions: [],
      interfaces: [],
      typeAliases: [],
      classes: [],
      variables: [],
      callers: [],
      callees: [],
      relatedTests: [],
      hasDynamicImportsOrReflection: false,
      limitations: ["Target file path failed path safety validation."]
    };
  }

  const project = new Project({
    useInMemoryFileSystem: true,
    skipLoadingLibFiles: true,
    compilerOptions: {
      target: ScriptTarget.ES2022,
      moduleResolution: ModuleResolutionKind.NodeNext,
      allowJs: true,
      checkJs: false,
      noEmit: true
    }
  });

  const loadedPaths = new Set<string>();
  const sourceFilesByRepoPath = new Map<string, SourceFile>();
  let skippedFilesCount = 0;

  const sortedEntries = Object.entries(params.files).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );

  for (const [rawPath, content] of sortedEntries) {
    const decision = evaluatePathFilter(rawPath, {
      ignorePatterns: params.config?.ignorePatterns,
      skipGeneratedDeclarations: false
    });

    if (!decision.included) {
      skippedFilesCount += 1;
      continue;
    }

    if (!JS_TS_EXTENSION_REGEX.test(decision.normalizedPath)) {
      continue;
    }

    if (Buffer.byteLength(content, "utf8") > maxFileBytes) {
      skippedFilesCount += 1;
      limitations.push(
        `Skipped AST parsing for large file "${decision.normalizedPath}" (> ${maxFileBytes} bytes).`
      );
      continue;
    }

    if (loadedPaths.size >= maxFiles && decision.normalizedPath !== targetRepoPath) {
      skippedFilesCount += 1;
      continue;
    }

    const virtualPath = toVirtualPath(decision.normalizedPath);
    const sf = project.createSourceFile(virtualPath, content, {
      overwrite: true
    });
    loadedPaths.add(decision.normalizedPath);
    sourceFilesByRepoPath.set(decision.normalizedPath, sf);
  }

  if (skippedFilesCount > 0 && loadedPaths.size >= maxFiles) {
    limitations.push(
      `AST project reached maxFiles limit (${maxFiles}); call graph across unparsed files is partial.`
    );
  }

  const targetSf = sourceFilesByRepoPath.get(targetRepoPath);
  if (!targetSf) {
    return {
      targetFilePath: targetRepoPath,
      analyzedFilesCount: loadedPaths.size,
      skippedFilesCount,
      imports: [],
      unresolvedImports: [],
      exportedFunctions: [],
      functionDefinitions: [],
      interfaces: [],
      typeAliases: [],
      classes: [],
      variables: [],
      callers: [],
      callees: [],
      relatedTests: [],
      hasDynamicImportsOrReflection: false,
      limitations: [
        ...limitations,
        `Target file "${targetRepoPath}" was not available as a parseable JS/TS file in the repository snapshot.`
      ]
    };
  }

  // 1. Collect imports from target file.
  const imports: AstImportInfo[] = [];
  const unresolvedImports: string[] = [];
  const directlyImportedFiles = new Set<SourceFile>();

  for (const imp of targetSf.getImportDeclarations()) {
    const specifier = imp.getModuleSpecifierValue();
    const resolvedSf = imp.getModuleSpecifierSourceFile();
    let resolvedPath: string | null = null;

    if (resolvedSf) {
      const candidate = fromVirtualPath(resolvedSf.getFilePath());
      if (loadedPaths.has(candidate)) {
        resolvedPath = candidate;
        directlyImportedFiles.add(resolvedSf);
      }
    } else {
      const fallback = resolveRelativeImportFallback(
        targetRepoPath,
        specifier,
        loadedPaths
      );
      if (fallback) {
        resolvedPath = fallback;
        const sf = sourceFilesByRepoPath.get(fallback);
        if (sf) directlyImportedFiles.add(sf);
      }
    }

    const importedNames: string[] = [];
    const defaultImp = imp.getDefaultImport();
    if (defaultImp) importedNames.push(defaultImp.getText());
    const nsImp = imp.getNamespaceImport();
    if (nsImp) importedNames.push(`* as ${nsImp.getText()}`);
    for (const named of imp.getNamedImports()) {
      importedNames.push(named.getName());
    }

    const isUnresolved = resolvedPath === null;
    if (isUnresolved) {
      unresolvedImports.push(specifier);
    }

    imports.push({
      moduleSpecifier: specifier,
      resolvedPath,
      importedNames,
      isTypeOnly: imp.isTypeOnly(),
      isUnresolved,
      line: imp.getStartLineNumber()
    });
  }

  if (unresolvedImports.length > 0) {
    limitations.push(
      `External or missing imports (${unresolvedImports.slice(0, 5).join(", ")}${unresolvedImports.length > 5 ? ", ..." : ""}) were not resolved; call-graph edges into those modules are incomplete.`
    );
  }

  // 2. Collect symbols from target file + directly imported repo files (for types/interfaces/definitions).
  const exportedFunctions: AstSymbolSnippet[] = [];
  const functionDefinitions: AstSymbolSnippet[] = [];
  const interfaces: AstSymbolSnippet[] = [];
  const typeAliases: AstSymbolSnippet[] = [];
  const classes: AstSymbolSnippet[] = [];
  const variables: AstSymbolSnippet[] = [];

  const targetSymbolsByName = new Map<
    string,
    { filePath: string; startLine: number; endLine: number }
  >();

  const extractFileSymbols = (sf: SourceFile, isTarget: boolean) => {
    const repoPath = fromVirtualPath(sf.getFilePath());

    for (const fn of sf.getFunctions()) {
      const name = fn.getName() ?? "<anonymous>";
      const startLine = fn.getStartLineNumber();
      const endLine = fn.getEndLineNumber();
      const isExported = fn.isExported();
      const touches =
        isTarget && overlapsChangedLines(startLine, endLine, changedSet);

      const snippet: AstSymbolSnippet = {
        name,
        kind: isExported ? "exported-function" : "function",
        filePath: repoPath,
        startLine,
        endLine,
        isExported,
        touchesChangedLines: touches,
        code: clipCodeLines(fn.getText())
      };

      if (isExported) exportedFunctions.push(snippet);
      functionDefinitions.push(snippet);

      if (isTarget) {
        targetSymbolsByName.set(name, { filePath: repoPath, startLine, endLine });
      }
    }

    for (const cls of sf.getClasses()) {
      const name = cls.getName() ?? "<anonymous>";
      const startLine = cls.getStartLineNumber();
      const endLine = cls.getEndLineNumber();
      const touches =
        isTarget && overlapsChangedLines(startLine, endLine, changedSet);

      classes.push({
        name,
        kind: "class",
        filePath: repoPath,
        startLine,
        endLine,
        isExported: cls.isExported(),
        touchesChangedLines: touches,
        code: clipCodeLines(cls.getText())
      });

      for (const method of cls.getMethods()) {
        const methodName = `${name}.${method.getName()}`;
        const mStart = method.getStartLineNumber();
        const mEnd = method.getEndLineNumber();
        const mTouches =
          isTarget && overlapsChangedLines(mStart, mEnd, changedSet);

        functionDefinitions.push({
          name: methodName,
          kind: "method",
          filePath: repoPath,
          startLine: mStart,
          endLine: mEnd,
          isExported: cls.isExported(),
          touchesChangedLines: mTouches,
          code: clipCodeLines(method.getText())
        });

        if (isTarget) {
          targetSymbolsByName.set(method.getName(), {
            filePath: repoPath,
            startLine: mStart,
            endLine: mEnd
          });
        }
      }
    }

    for (const iface of sf.getInterfaces()) {
      const startLine = iface.getStartLineNumber();
      const endLine = iface.getEndLineNumber();
      interfaces.push({
        name: iface.getName(),
        kind: "interface",
        filePath: repoPath,
        startLine,
        endLine,
        isExported: iface.isExported(),
        touchesChangedLines:
          isTarget && overlapsChangedLines(startLine, endLine, changedSet),
        code: clipCodeLines(iface.getText())
      });
    }

    for (const alias of sf.getTypeAliases()) {
      const startLine = alias.getStartLineNumber();
      const endLine = alias.getEndLineNumber();
      typeAliases.push({
        name: alias.getName(),
        kind: "type-alias",
        filePath: repoPath,
        startLine,
        endLine,
        isExported: alias.isExported(),
        touchesChangedLines:
          isTarget && overlapsChangedLines(startLine, endLine, changedSet),
        code: clipCodeLines(alias.getText())
      });
    }

    for (const varStmt of sf.getVariableStatements()) {
      const isExported = varStmt.isExported();
      for (const decl of varStmt.getDeclarations()) {
        const init = decl.getInitializer();
        const startLine = varStmt.getStartLineNumber();
        const endLine = varStmt.getEndLineNumber();
        const touches =
          isTarget && overlapsChangedLines(startLine, endLine, changedSet);

        if (
          init &&
          (Node.isArrowFunction(init) || Node.isFunctionExpression(init))
        ) {
          const fnSnippet: AstSymbolSnippet = {
            name: decl.getName(),
            kind: isExported ? "exported-function" : "function",
            filePath: repoPath,
            startLine,
            endLine,
            isExported,
            touchesChangedLines: touches,
            code: clipCodeLines(varStmt.getText())
          };
          if (isExported) exportedFunctions.push(fnSnippet);
          functionDefinitions.push(fnSnippet);

          if (isTarget) {
            targetSymbolsByName.set(decl.getName(), {
              filePath: repoPath,
              startLine,
              endLine
            });
          }
        } else if (isTarget || isExported) {
          variables.push({
            name: decl.getName(),
            kind: "variable",
            filePath: repoPath,
            startLine,
            endLine,
            isExported,
            touchesChangedLines: touches,
            code: clipCodeLines(varStmt.getText(), 20)
          });
        }
      }
    }
  };

  extractFileSymbols(targetSf, true);
  for (const importedSf of directlyImportedFiles) {
    extractFileSymbols(importedSf, false);
  }

  // 3. Detect dynamic imports / reflection in target file + analyze callees and callers.
  let hasDynamicImportsOrReflection = false;
  const typeChecker = project.getTypeChecker();

  const callees: AstCallRelation[] = [];
  const seenCallees = new Set<string>();

  for (const callExpr of targetSf.getDescendantsOfKind(
    SyntaxKind.CallExpression
  )) {
    const expr = callExpr.getExpression();

    if (
      expr.getKind() === SyntaxKind.ImportKeyword ||
      Node.isElementAccessExpression(expr)
    ) {
      hasDynamicImportsOrReflection = true;
      continue;
    }

    const exprText = expr.getText();
    if (
      exprText.startsWith("Reflect.") ||
      exprText === "eval" ||
      exprText === "Function"
    ) {
      hasDynamicImportsOrReflection = true;
    }

    const callLine = callExpr.getStartLineNumber();
    // Prioritize calls inside or near changed lines when changedLines are supplied.
    if (changedSet.size > 0) {
      const caller = getEnclosingCallableName(callExpr);
      if (
        caller.name !== "<module>" &&
        !overlapsChangedLines(caller.startLine, caller.endLine, changedSet) &&
        !changedSet.has(callLine)
      ) {
        continue;
      }
    }

    const symbol = typeChecker.getSymbolAtLocation(expr);
    const resolvedSymbol = symbol?.getAliasedSymbol() ?? symbol;
    const declarations = resolvedSymbol?.getDeclarations() ?? [];

    for (const decl of declarations) {
      const declSf = decl.getSourceFile();
      const declRepoPath = fromVirtualPath(declSf.getFilePath());
      if (!loadedPaths.has(declRepoPath)) continue;

      const caller = getEnclosingCallableName(callExpr);
      const calleeName = exprText;
      const calleeStart = decl.getStartLineNumber();
      const calleeEnd = decl.getEndLineNumber();
      const dedupKey = `${caller.name}|${declRepoPath}|${calleeStart}|${callLine}`;
      if (seenCallees.has(dedupKey)) continue;
      seenCallees.add(dedupKey);

      callees.push({
        callerName: caller.name,
        callerFilePath: targetRepoPath,
        callerStartLine: caller.startLine,
        callerEndLine: caller.endLine,
        calleeName,
        calleeFilePath: declRepoPath,
        calleeStartLine: calleeStart,
        calleeEndLine: calleeEnd,
        callSiteLine: callLine,
        snippet: clipCodeLines(decl.getText(), 40)
      });

      if (callees.length >= maxRelations) break;
    }
    if (callees.length >= maxRelations) break;
  }

  // 4. Find callers across other parsed repository files.
  const callers: AstCallRelation[] = [];
  const seenCallers = new Set<string>();

  for (const [candidatePath, sf] of sourceFilesByRepoPath.entries()) {
    if (callers.length >= maxRelations) break;

    // Check whether this file imports the target file (or is the target file itself).
    let importsTarget = candidatePath === targetRepoPath;
    const importedTargetNames = new Set<string>();

    if (!importsTarget) {
      for (const imp of sf.getImportDeclarations()) {
        const resolvedSf = imp.getModuleSpecifierSourceFile();
        const resolvedRepoPath = resolvedSf
          ? fromVirtualPath(resolvedSf.getFilePath())
          : resolveRelativeImportFallback(
              candidatePath,
              imp.getModuleSpecifierValue(),
              loadedPaths
            );
        if (resolvedRepoPath === targetRepoPath) {
          importsTarget = true;
          for (const named of imp.getNamedImports()) {
            importedTargetNames.add(named.getAliasNode()?.getText() ?? named.getName());
          }
          const def = imp.getDefaultImport();
          if (def) importedTargetNames.add(def.getText());
        }
      }
    }

    if (!importsTarget) continue;

    for (const callExpr of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = callExpr.getExpression();
      const exprName = Node.isPropertyAccessExpression(expr)
        ? expr.getName()
        : expr.getText();

      const symbol = typeChecker.getSymbolAtLocation(expr);
      const resolvedSymbol = symbol?.getAliasedSymbol() ?? symbol;
      const decls = resolvedSymbol?.getDeclarations() ?? [];

      let matchedTarget: { startLine: number; endLine: number } | undefined;
      for (const decl of decls) {
        if (fromVirtualPath(decl.getSourceFile().getFilePath()) === targetRepoPath) {
          matchedTarget = {
            startLine: decl.getStartLineNumber(),
            endLine: decl.getEndLineNumber()
          };
          break;
        }
      }

      if (!matchedTarget && importedTargetNames.has(exprName)) {
        const byName = targetSymbolsByName.get(exprName);
        if (byName) {
          matchedTarget = {
            startLine: byName.startLine,
            endLine: byName.endLine
          };
        }
      }

      if (!matchedTarget) continue;

      const callerInfo = getEnclosingCallableName(callExpr);
      const callLine = callExpr.getStartLineNumber();
      const key = `${candidatePath}|${callerInfo.name}|${callLine}|${exprName}`;
      if (seenCallers.has(key)) continue;
      seenCallers.add(key);

      const lineText =
        sf.getFullText().split(/\r?\n/)[callLine - 1]?.trim() ??
        callExpr.getText();

      callers.push({
        callerName: callerInfo.name,
        callerFilePath: candidatePath,
        callerStartLine: callerInfo.startLine,
        callerEndLine: callerInfo.endLine,
        calleeName: exprName,
        calleeFilePath: targetRepoPath,
        calleeStartLine: matchedTarget.startLine,
        calleeEndLine: matchedTarget.endLine,
        callSiteLine: callLine,
        snippet: lineText
      });

      if (callers.length >= maxRelations) break;
    }
  }

  // 5. Discover related test files via naming conventions or imports.
  const relatedTests: AstRelatedTestFile[] = [];
  const seenTests = new Set<string>();
  const targetStem = stripExtension(targetRepoPath.split("/").pop() ?? "");
  const testSuffixes = params.config?.testFileConventions ?? DEFAULT_TEST_SUFFIXES;

  for (const [candidatePath, sf] of sourceFilesByRepoPath.entries()) {
    if (!isTestFilePath(candidatePath)) continue;

    let reason: "naming-convention" | "imports-target" | null = null;

    for (const imp of sf.getImportDeclarations()) {
      const resolvedSf = imp.getModuleSpecifierSourceFile();
      const resolvedRepoPath = resolvedSf
        ? fromVirtualPath(resolvedSf.getFilePath())
        : resolveRelativeImportFallback(
            candidatePath,
            imp.getModuleSpecifierValue(),
            loadedPaths
          );
      if (resolvedRepoPath === targetRepoPath) {
        reason = "imports-target";
        break;
      }
    }

    if (!reason) {
      const candidateName = stripExtension(candidatePath.split("/").pop() ?? "");
      if (
        testSuffixes.some(
          (suffix) => candidateName === `${targetStem}${suffix}`
        )
      ) {
        reason = "naming-convention";
      }
    }

    if (reason && !seenTests.has(candidatePath)) {
      seenTests.add(candidatePath);
      const text = sf.getFullText();
      relatedTests.push({
        filePath: candidatePath,
        reason,
        lineCount: text.split(/\r?\n/).length,
        excerpt: clipCodeLines(text, 60)
      });
    }
  }

  if (hasDynamicImportsOrReflection) {
    limitations.push(
      "Dynamic imports, eval, or reflection/computed calls were detected; static call-graph resolution may be incomplete."
    );
  }

  return {
    targetFilePath: targetRepoPath,
    analyzedFilesCount: loadedPaths.size,
    skippedFilesCount,
    imports,
    unresolvedImports,
    exportedFunctions,
    functionDefinitions,
    interfaces,
    typeAliases,
    classes,
    variables,
    callers,
    callees,
    relatedTests,
    hasDynamicImportsOrReflection,
    limitations
  };
}
