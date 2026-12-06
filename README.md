# ReviewPilot — AI-Powered Code Review Bot

**Version:** `0.2.0`  
**Status:** Phase 1 and Phase 2 development completed  
**Stack:** TypeScript, React, Vite, Node.js, Fastify, Zod, ESLint, ts-morph, Groq SDK, Vitest

ReviewPilot is an AI-assisted JavaScript and TypeScript code review tool that combines deterministic static analysis, repository intelligence, security analysis, and evidence-verified AI findings.

It analyzes individual source files as well as multi-file Pull Request diffs, retrieves relevant repository context, identifies potential security and code-quality issues, and produces ranked findings with accurate source locations.

The goal is to make code reviews more reliable by combining traditional static analysis with AI while reducing unsupported AI-generated findings.

---

## Features

### 1. Deterministic Code Analysis

- JavaScript and TypeScript source-code analysis.
- TypeScript syntax diagnostics.
- In-memory ESLint analysis.
- Detection of `eval`, `new Function`, and unsafe `innerHTML` assignments.
- Heuristic detection of potential hard-coded secrets.
- React and React Hooks rule checking.
- Structured findings with severity, confidence, source location, explanation, and remediation.

### 2. Two-Pass AI-Assisted Code Review

ReviewPilot uses a two-pass AI review workflow through the Groq API.

**Pass 1 — AI Detection**
- Analyzes source code and repository context.
- Generates structured findings.
- Uses Zod schemas to validate AI responses.
- Treats submitted source code as untrusted input.

**Evidence Validation**
- Checks whether AI-provided evidence exists in the source.
- Validates snippet uniqueness.
- Corrects line and column positions.
- Rejects unsupported or mismatched evidence.

**Pass 2 — AI Verification**
- Independently verifies evidence-validated findings.
- Confirms or rejects proposed findings.
- Prevents unverified AI findings from entering the final review.

If AI review is unavailable, deterministic findings remain available.

Supported AI review statuses:
- `completed`
- `skipped`
- `unavailable`

### 3. PR Diff Ingestion

ReviewPilot supports unified Git diff analysis across multiple files.

- Parses multiple changed files and diff hunks.
- Identifies added, deleted, modified, and renamed files.
- Tracks old and new file line numbers.
- Handles empty and binary files.
- Detects malformed diff input.
- Preserves original diff information.

### 4. Changed File Filtering

Avoids wasting analysis resources on irrelevant files.

Default exclusions include:

- `node_modules/`
- `dist/`
- `build/`
- `coverage/`
- `.next/`
- `generated/`
- `vendor/`
- Package lockfiles.
- Minified JavaScript bundles.
- Generated TypeScript declaration files.

Supports configurable inclusion and exclusion patterns.

Path normalization and traversal protection help prevent unsafe repository paths.

### 5. Changed-Line Analysis

Supports three review modes:

| Mode | Description |
|---|---|
| `changed-lines` | Focuses on newly added or modified code |
| `hybrid` | Reviews changed code and relevant existing context |
| `full-file` | Reviews entire changed files |

Additional capabilities:

- Maps findings to actual source line numbers.
- Supports vulnerabilities spanning multiple lines.
- Avoids inline comments on deleted lines.
- Distinguishes newly introduced issues from pre-existing issues.
- Preserves relevant unchanged context.

### 6. AST-Based Repository Context Retrieval

Uses `ts-morph` for read-only TypeScript AST analysis.

Retrieves relevant:

- Imports and exports.
- Functions and methods.
- Callers and callees.
- Interfaces and type aliases.
- Classes and variable declarations.
- Related test files.

Static call-graph analysis reports limitations when dynamic imports, reflection, or unresolved dependencies prevent reliable resolution.

Repository code is not executed during AST analysis.

### 7. Token-Budgeted Context Builder

Builds structured repository context for AI analysis without sending the entire repository.

Context priority:

1. Changed code and diff hunks.
2. Relevant function definitions.
3. Related types and interfaces.
4. Relevant callers and callees.
5. Related test excerpts.

Features:

- Configurable token budget.
- Pluggable token estimation.
- Duplicate snippet removal.
- Safe truncation at line boundaries.
- Included and excluded context tracking.
- Secret redaction and exclusion before AI context construction.

### 8. TypeScript Type Checking

Supports TypeScript project-level diagnostics.

- Discovers TypeScript configuration.
- Reports semantic diagnostics.
- Maps errors to files and line numbers.
- Handles invalid or missing configuration gracefully.
- Avoids executing arbitrary repository scripts.
- Handles untrusted compiler configuration defensively.

### 9. Security Analyzer Integrations

ReviewPilot supports optional external security analyzers.

| Analyzer | Purpose |
|---|---|
| ESLint | Code-quality and rule violations |
| TypeScript | Syntax and semantic diagnostics |
| Semgrep | Configurable security rules |
| Gitleaks | Secret detection |
| npm audit | npm dependency vulnerabilities |
| OSV-Scanner | Open-source dependency vulnerabilities |

External analyzers can be enabled or disabled through review configuration.

If an optional executable is unavailable, the review reports its status rather than crashing the complete pipeline.

Secret values are redacted from Gitleaks findings and logs.

### 10. Finding Ranking, Risk and Code Strength Score

ReviewPilot includes the Phase 1 finding-management system.

**Finding ranking**
- Severity.
- Security priority.
- Blast radius.
- Confidence.
- Verification status.

**Confidence filtering**
- Configurable minimum confidence.
- Deterministic findings are preserved according to the configured policy.
- Unknown confidence is handled explicitly.

**Deduplication**
- Conservative cross-source deduplication.
- Preserves distinct security issues.
- Supports findings from deterministic, AI, and dependency analysis sources.

**Comment limits**
- Configurable maximum finding count.
- Highest-ranked findings are retained.
- Complete findings remain available separately from the capped presentation list.

**PR Risk**
- Critical.
- High.
- Medium.
- Low.

Risk calculation considers severity, confidence, verification status, and blast radius.

**Code Strength Score**

The score uses seven weighted dimensions:

| Dimension | Weight |
|---|---:|
| Correctness | 25% |
| Security | 25% |
| Reliability | 15% |
| Testing | 15% |
| Maintainability | 10% |
| Performance | 5% |
| Type Safety | 5% |
| **Total** | **100%** |

Unmeasured dimensions are marked unavailable rather than receiving fabricated scores.

---

## Architecture

### Review Pipeline

```text
              PR Diff / Source Code
                       |
                       v
               Diff Ingestion
                       |
                       v
               File Filtering
                       |
                       v
              Changed-Line Mapping
                       |
                       v
              Deterministic Review
                       |
             +---------+---------+
             |                   |
             v                   v
       TypeScript Check     Security Tools
             |                   |
             +---------+---------+
                       |
                       v
               AST Context Retrieval
                       |
                       v
             Token-Budgeted Context
                       |
                       v
                 AI Detection
                       |
                       v
              Evidence Validation
                       |
                       v
                AI Verification
                       |
                       v
              Finding Normalization
                       |
                       v
                  Deduplication
                       |
                       v
              Confidence Filtering
                       |
                       v
                Finding Ranking
                       |
                       v
               Final PR Risk Score
                       |
                       v
              Code Strength Score
                       |
                       v
                 Review Result
```

### Project Structure

```text
reviewpilot/
|
├── apps/
|   |
|   ├── api/
|   |   └── src/
|   |       ├── ai-review.ts
|   |       ├── ai-evidence-validator.ts
|   |       ├── ai-verifier.ts
|   |       ├── app.ts
|   |       └── __tests__/
|   |
|   └── web/
|       └── src/
|           ├── App.tsx
|           └── ...
|
├── packages/
|   |
|   └── review-engine/
|       └── src/
|           |
|           ├── __tests__/
|           ├── diff/
|           |   ├── parser.ts
|           |   ├── filter.ts
|           |   └── review.ts
|           |
|           ├── context/
|           |   ├── ast.ts
|           |   └── builder.ts
|           |
|           ├── diagnostics/
|           |   └── typescript.ts
|           |
|           ├── analyzers/
|           |   ├── runner.ts
|           |   ├── semgrep.ts
|           |   ├── gitleaks.ts
|           |   ├── npm-audit.ts
|           |   └── osv-scanner.ts
|           |
|           ├── pipeline/
|           |   └── repository-review.ts
|           |
|           ├── confidence.ts
|           ├── dedup.ts
|           ├── index.ts
|           ├── limits.ts
|           ├── ranking.ts
|           ├── risk.ts
|           ├── scoring.ts
|           └── types.ts
|
├── package.json
├── package-lock.json
├── tsconfig.base.json
├── .env.example
├── .gitignore
└── README.md
```

---

## Tech Stack

| Component | Technology |
|---|---|
| Frontend | React, TypeScript, Vite |
| Backend | Node.js, TypeScript, Fastify |
| AI Integration | Groq SDK |
| AI Validation | Zod |
| Static Analysis | ESLint, TypeScript |
| AST Analysis | ts-morph |
| Security Analysis | Semgrep, Gitleaks, npm audit, OSV-Scanner |
| Testing | Vitest |
| Package Management | npm Workspaces |

---

## Installation and Setup

### Requirements

- Node.js 20 or newer.
- npm 10 or newer.
- Git.
- Groq API key for AI-assisted reviews.

### 1. Clone the repository

```bash
git clone https://github.com/Chandana-2024/reviewpilot.git

cd reviewpilot
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a `.env` file in the project root.

```env
HOST=127.0.0.1
PORT=3001
WEB_ORIGIN=http://localhost:5173

GROQ_API_KEY=your_groq_api_key
GROQ_MODEL=openai/gpt-oss-120b
```

Optional configuration:

```env
REVIEW_MIN_CONFIDENCE=0.5
REVIEW_MAX_COMMENTS=25
```

**Security warning:**

- Never hardcode API keys.
- Never commit `.env` files.
- Keep `.env.example` free of actual credentials.
- Do not expose API keys in frontend code.

### 4. Start the application

```bash
npm run dev
```

Frontend:

```text
http://127.0.0.1:5173
```

API:

```text
http://127.0.0.1:3001
```

Health check:

```text
http://127.0.0.1:3001/health
```

---

## API Usage

### 1. Single-File Review

Endpoint:

```http
POST /api/review
```

Example request:

```json
{
  "filename": "src/example.ts",
  "code": "export function run(x: string) { return eval(x); }"
}
```

This endpoint reviews a single source file using the existing review pipeline.

### 2. PR Diff Review

Endpoint:

```http
POST /api/review/diff
```

Example request:

```json
{
  "repositoryId": "Chandana-2024/reviewpilot",
  "pullRequestId": 12,
  "baseSha": "1111aaaa",
  "headSha": "2222bbbb",
  "diff": "diff --git a/src/app.ts b/src/app.ts\n...",
  "files": {
    "tsconfig.json": "{\"compilerOptions\":{\"strict\":true}}",
    "src/app.ts": "export function example() {}"
  },
  "config": {
    "reviewMode": "changed-lines",
    "minConfidence": 0.5,
    "maxComments": 25,
    "tokenBudget": 4000,
    "enableTypeCheck": true,
    "enableAstContext": true,
    "analyzers": {
      "semgrep": {
        "enabled": false
      },
      "gitleaks": {
        "enabled": false
      },
      "npmAudit": {
        "enabled": false
      },
      "osvScanner": {
        "enabled": false
      }
    }
  }
}
```

The exact accepted fields and defaults are defined by the API's Zod request schema.

---

## Testing and Verification

Run commands from the repository root.

### Type checking

```bash
npm run typecheck
```

### Build all workspaces

```bash
npm run build
```

### Run complete test suite

```bash
npm test
```

### Run review-engine tests

```bash
npm run test --workspace=@review-bot/review-engine
```

### Run API tests

```bash
npm run test --workspace=@review-bot/api
```

### Check dependency vulnerabilities

```bash
npm audit
```

The test suite includes coverage for finding schemas, risk calculations, scoring, confidence filtering, ranking, deduplication, limits, AI evidence validation, AI verification, API behavior, and repository analysis modules.

---

## Security and Limitations

ReviewPilot is designed with untrusted source code and repository content in mind.

- Submitted source code is analyzed as text or through AST processing; arbitrary repository application code is not executed.
- Repository paths are validated to prevent traversal.
- External analyzers use controlled process execution, argument arrays, timeouts, and output limits.
- API credentials are excluded from analyzer environments.
- npm audit uses controlled dependency inputs and avoids running repository lifecycle scripts.
- Gitleaks findings redact discovered secret values.
- AI-generated findings are not guaranteed to be correct.
- Evidence validation and AI verification reduce unsupported findings but cannot guarantee complete detection.
- Static call-graph analysis cannot resolve every dynamic import, reflection pattern, or external dependency.
- Dependency analysis depends on available manifests, lockfiles, and analyzer configuration.
- Optional external security tools must be installed separately.
- Code Strength dimensions without measurable evidence remain unavailable.

**Important:** ReviewPilot is a development prototype, not a replacement for professional security auditing, CI security controls, or established static-analysis platforms.

Do not submit production credentials or confidential source code without reviewing the data-handling implications of your AI provider.

---

## Development Roadmap

| Phase | Scope | Status |
|---|---|---|
| Phase 1 | Review Engine Foundation, AI Verification, Risk and Scoring | Completed |
| Phase 2 | PR Diff Ingestion and Repository Intelligence | Completed |
| Phase 3 | GitHub App, Webhooks, Async Queue and Database | Planned |
| Phase 4 | Dashboard, Authentication, Billing and Benchmarking | Planned |
| Future | Additional languages and enterprise capabilities | Future scope |

### Planned Phase 3

- GitHub App integration.
- Signed webhook verification.
- Octokit integration.
- Automated PR summaries and inline comments.
- GitHub Check Runs.
- Redis and BullMQ background processing.
- PostgreSQL persistence.
- Review history and feedback.
- Isolated repository analysis environments.

---

## Author

**Developed as an AI-assisted code review project.**

GitHub: [Chandana-2024](https://github.com/Chandana-2024)

Project Repository: [ReviewPilot](https://github.com/Chandana-2024/reviewpilot)

---

**ReviewPilot — Making Code Reviews Smarter, Safer, and More Reliable.**
