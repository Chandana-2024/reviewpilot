# ReviewPilot — AI-Powered Code Review Bot

**Version:** `0.2.0` (Development)  
**Status:** AI-assisted prototype

ReviewPilot is an AI-assisted JavaScript and TypeScript code review tool that combines deterministic static analysis with AI-generated findings, evidence validation, and a separate AI verification step.

The goal is to identify potentially risky code, provide actionable explanations, and reduce unsupported AI-generated findings.

## Features

### 1. Deterministic Code Analysis
- JavaScript and TypeScript source-code review.
- Syntax diagnostics.
- Detection of risky patterns such as `eval`, `new Function`, and unsafe `innerHTML` assignments.
- Heuristic detection of hard-coded secrets.
- Findings include severity, confidence, source location, explanation, and suggested remediation.

### 2. AI-Assisted Code Review
- Uses the Groq API for AI-powered code analysis.
- Generates structured findings in JSON format.
- Uses Zod schemas to validate AI responses.
- Rejects malformed responses and unsupported evidence.

### 3. Evidence Validation
- Checks whether AI-provided evidence exists in the submitted source code.
- Validates reported line and column positions.
- Rejects findings with invalid or mismatched evidence.
- Helps prevent unsupported findings from reaching the final review.

### 4. AI Verification
- Sends evidence-validated findings through a separate verification step.
- Accepts only explicitly verified AI findings.
- Handles duplicate, missing, rejected, and unavailable verification results.
- Preserves deterministic findings if AI review fails.

### 5. API Reliability
- Fastify-based API.
- Request validation using Zod.
- Rate limiting and CORS configuration.
- Deterministic fallback when the AI service is unavailable.
- Structured AI review statuses: `completed`, `skipped`, and `unavailable`.

## How It Works

```text
           Source Code
                |
                v
       Deterministic Review
                |
                v
        AI Review (Groq)
                |
                v
       Evidence Validation
                |
                v
         AI Verification
                |
                v
     Keep Verified AI Findings
                |
                v
       Deduplicate Findings
                |
                v
         Final Review Result
```

If the Groq API key is missing or an AI step fails, ReviewPilot returns deterministic findings instead.

## Tech Stack

| Component | Technology |
|---|---|
| Frontend | React, Vite |
| Backend | Node.js, TypeScript, Fastify |
| AI Integration | Groq SDK |
| AI Model | Configurable through `GROQ_MODEL` |
| Validation | Zod |
| Testing | Vitest |
| Package Management | npm Workspaces |

## Project Structure

```text
reviewpilot/
├── apps/
│   ├── api/
│   │   └── src/
│   │       ├── ai-review.ts
│   │       ├── ai-evidence-validator.ts
│   │       ├── ai-verifier.ts
│   │       ├── app.ts
│   │       └── __tests__/
│   └── web/
├── packages/
│   └── review-engine/
├── package.json
└── README.md
```

## Requirements

- Node.js 20 or newer
- npm 10 or newer
- Groq API key for AI-assisted reviews

Check your installed versions:

```bash
node --version
npm --version
```

## Installation and Setup

Clone the repository:

```bash
git clone https://github.com/Chandana-2024/reviewpilot.git
cd reviewpilot
```

Install dependencies:

```bash
npm install
```

Create a `.env` file in the project root:

```env
HOST=127.0.0.1
PORT=3001
WEB_ORIGIN=http://localhost:5173

GROQ_API_KEY=your_groq_api_key
GROQ_MODEL=openai/gpt-oss-120b
```

Keep your API key private. Never commit your actual `.env` file.

Start the application:

```bash
npm run dev
```

Open the frontend:

`http://localhost:5173`

The API runs at:

`http://127.0.0.1:3001`

Health check:

`http://127.0.0.1:3001/health`

## Testing

Run the complete test suite:

```bash
npm test
```

Run type checking:

```bash
npm run typecheck
```

Build all workspaces:

```bash
npm run build
```

Run API tests separately:

```bash
npm run test --workspace=@review-bot/api
```

## Security and Limitations

- Submitted source code is analyzed as text and is not executed by the review API.
- The API request body is limited to 256 KiB.
- The API uses rate limiting.
- The secret detector is heuristic and may produce false positives or miss secrets.
- AI-generated findings are not guaranteed to be correct.
- Evidence validation and AI verification reduce unsupported findings but do not guarantee that every issue is detected.
- Do not submit production secrets or confidential source code.
- This is a development prototype, not a replacement for professional security auditing or established static-analysis tools.

## Future Improvements

- GitHub App integration for automated pull-request reviews.
- Parser-aware analysis and deeper TypeScript diagnostics.
- Improved bug detection and false-positive benchmarking.
- Review history and persistent storage.
- Advanced reporting and code-quality metrics.
- Deployment and production-readiness improvements.

## Author

**Developed as an AI-assisted code review project.**

GitHub: [Chandana-2024](https://github.com/Chandana-2024)

Repository: [ReviewPilot](https://github.com/Chandana-2024/reviewpilot)
