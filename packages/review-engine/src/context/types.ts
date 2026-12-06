export interface AstImportInfo {
  moduleSpecifier: string;
  resolvedPath: string | null;
  importedNames: string[];
  isTypeOnly: boolean;
  isUnresolved: boolean;
  line: number;
}

export interface AstSymbolSnippet {
  name: string;
  kind:
    | "function"
    | "exported-function"
    | "method"
    | "class"
    | "interface"
    | "type-alias"
    | "variable";
  filePath: string;
  startLine: number;
  endLine: number;
  isExported: boolean;
  touchesChangedLines: boolean;
  code: string;
}

export interface AstCallRelation {
  callerName: string;
  callerFilePath: string;
  callerStartLine: number;
  callerEndLine: number;
  calleeName: string;
  calleeFilePath: string;
  calleeStartLine: number;
  calleeEndLine: number;
  callSiteLine: number;
  snippet: string;
}

export interface AstRelatedTestFile {
  filePath: string;
  reason: "naming-convention" | "imports-target";
  lineCount: number;
  excerpt: string;
}

export interface AstContextConfig {
  /** Maximum number of repository files loaded into the AST project (default: 200). */
  maxFiles?: number | undefined;
  /** Maximum single-file size in bytes parsed by the AST project (default: 262144). */
  maxFileBytes?: number | undefined;
  /** Maximum callers/callees returned (default: 20 each). */
  maxRelations?: number | undefined;
  /** Test file naming conventions (suffixes before extension). */
  testFileConventions?: readonly string[] | undefined;
  /** Ignore patterns passed to the file filter so vendor/generated files are never parsed. */
  ignorePatterns?: readonly string[] | undefined;
}

export interface AstContextResult {
  targetFilePath: string;
  analyzedFilesCount: number;
  skippedFilesCount: number;
  imports: AstImportInfo[];
  unresolvedImports: string[];
  exportedFunctions: AstSymbolSnippet[];
  functionDefinitions: AstSymbolSnippet[];
  interfaces: AstSymbolSnippet[];
  typeAliases: AstSymbolSnippet[];
  classes: AstSymbolSnippet[];
  variables: AstSymbolSnippet[];
  callers: AstCallRelation[];
  callees: AstCallRelation[];
  relatedTests: AstRelatedTestFile[];
  hasDynamicImportsOrReflection: boolean;
  limitations: string[];
}
