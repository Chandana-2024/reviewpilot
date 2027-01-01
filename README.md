# ReviewPilot AI — Automated GitHub Pull Request Code Review Bot

ReviewPilot AI is an AI-powered GitHub Pull Request review system that analyzes code changes, identifies potential bugs and security issues, evaluates code quality, and publishes actionable feedback directly on GitHub Pull Requests.

It integrates GitHub App webhooks, an AI-powered review engine, repository intelligence, background job processing, and a web dashboard to streamline the code review process.

The goal is to help developers identify potential problems earlier and make Pull Request reviews more informative and efficient.

---

## Project Overview

Traditional code reviews can be time-consuming, especially when developers need to inspect large changes and identify security vulnerabilities, risky patterns, and potential bugs.

ReviewPilot AI automates parts of this process.

When a developer opens or updates a Pull Request, ReviewPilot receives the GitHub webhook event, processes the changed code, runs its review pipeline, and publishes findings back to the Pull Request.

### Key Highlights

- Automated GitHub Pull Request review.
- AI-assisted code analysis using Groq.
- Security and bug-risk detection.
- Risk-level classification for findings.
- Code strength scoring.
- Inline review comments on changed code.
- Pull Request summary comments.
- Background processing using BullMQ and Redis.
- Repository and Pull Request intelligence.
- Web dashboard for review-related information.
- Persistent review data using PostgreSQL and Prisma.

---

## How It Works

```mermaid
flowchart TD
    A[Developer opens or updates a Pull Request] --> B[GitHub App Webhook]
    B --> C[Fastify API]
    C --> D[Webhook Validation and Event Processing]
    D --> E[Background Job Queue]
    E --> F[Redis and BullMQ]
    F --> G[Review Worker]
    G --> H[Repository and PR Analysis]
    H --> I[AI Review Engine]
    I --> J[Findings and Risk Assessment]
    J --> K[Review Result Storage]
    K --> L[GitHub API]
    L --> M[Inline Comments and Summary]
    K --> N[Web Dashboard]
```

### Review Workflow

1. A developer opens, reopens, or updates a GitHub Pull Request.
2. GitHub sends a webhook event to the ReviewPilot API.
3. The API validates the webhook signature and processes the event.
4. A background job is added to the Redis-backed BullMQ queue.
5. The review worker retrieves Pull Request information and analyzes the changes.
6. The review engine evaluates the code and generates findings.
7. Findings are classified by severity and confidence.
8. Review results are persisted in PostgreSQL.
9. ReviewPilot publishes supported inline comments and a summary comment to GitHub.
10. Review information can also be accessed through the web application.

---

## Features

### 1. AI-Powered Code Review

ReviewPilot uses an AI-assisted review engine to analyze code changes and identify potential problems.

It focuses on areas such as:

- Potential bugs and incorrect logic.
- Security-sensitive code patterns.
- Risky coding practices.
- Code quality concerns.
- Potentially unsafe operations.

### 2. Security Findings

The system can identify potentially dangerous code patterns and explain why they may be risky.

For example, a test Pull Request containing dynamic code execution through `eval()` was reviewed, and ReviewPilot generated a Critical security finding.

The finding explained the risk of executing untrusted input and recommended safer alternatives.

### 3. Risk Classification

Review findings are assigned severity levels to help developers prioritize issues.

Supported severity categories include:

- Critical
- High
- Medium
- Low
- Informational

### 4. Code Strength Score

ReviewPilot generates a code strength score to provide a high-level view of the reviewed changes.

The score is based on available review signals. It should not be interpreted as a complete measure of software quality, correctness, or production readiness.

### 5. GitHub Integration

ReviewPilot integrates with GitHub through a GitHub App.

It supports the Pull Request review workflow, including:

- Receiving Pull Request webhook events.
- Processing relevant Pull Request changes.
- Publishing inline review comments.
- Publishing review summary comments.
- Tracking review processing results.

### 6. Background Job Processing

Review jobs are processed asynchronously using BullMQ and Redis.

This separates webhook handling from longer-running review operations and helps the API respond without waiting for the entire review to finish.

### 7. Repository Intelligence

The review pipeline uses Pull Request and repository information to understand the changes being reviewed and provide more relevant feedback.

### 8. Web Dashboard

The project includes a React-based web application for accessing review-related information and interacting with the ReviewPilot system.

---

## Technology Stack

| Component | Technologies |
|---|---|
| Backend API | Node.js, TypeScript, Fastify |
| Frontend | React, TypeScript, Vite |
| AI Provider | Groq |
| Review Engine | TypeScript |
| GitHub Integration | GitHub App, Octokit |
| Database | PostgreSQL |
| ORM | Prisma |
| Background Jobs | BullMQ |
| Queue and Cache | Redis |
| Containerization | Docker, Docker Compose |
| Testing | Vitest, Playwright |
| Development Tools | npm Workspaces |

---

## System Architecture

ReviewPilot is structured as a modular monorepo.

```text
reviewpilot/
│
├── apps/
│   ├── api/
│   │   ├── src/
│   │   └── prisma/
│   │
│   └── web/
│       └── src/
│
├── packages/
│   └── review-engine/
│       └── src/
│
├── docs/
│   └── screenshots/
│
├── .github/
│   └── workflows/
│
├── compose.yaml
├── package.json
├── README.md
└── .env.example
```

### Main Components

**1. API — `apps/api`**

Responsible for:

- HTTP endpoints.
- GitHub webhook handling.
- Request validation.
- Job creation and dispatch.
- Backend communication.

**2. Review Engine — `packages/review-engine`**

Responsible for:

- Code review logic.
- AI-assisted analysis.
- Finding generation.
- Risk classification.
- Review scoring.

**3. Web Application — `apps/web`**

Provides the frontend interface for accessing ReviewPilot functionality and review-related information.

**4. Background Worker**

Processes queued Pull Request review jobs and coordinates review execution and GitHub feedback publishing.

**5. PostgreSQL and Prisma**

PostgreSQL stores application and review data, while Prisma provides database access and schema management.

**6. Redis and BullMQ**

Redis supports the background job queue, while BullMQ manages asynchronous review processing.

---

## Getting Started

### Prerequisites

Install the following before running the project:

- Node.js (use a version compatible with the project configuration).
- npm.
- Docker Desktop.
- Git.
- A Groq API key.
- A GitHub account.

For live GitHub integration, you also need a configured GitHub App.

### 1. Clone the Repository

```bash
git clone https://github.com/Chandana-2024/reviewpilot.git
cd reviewpilot
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create your local environment files using the provided examples.

```bash
# Copy the root example
cp .env.example .env
```

If the API has its own environment example, configure that as well:

```bash
cp apps/api/.env.example apps/api/.env
```

Use the actual environment variable names documented in the example files.

Configure the required values for:

- Database connection.
- Redis connection.
- Groq API access.
- GitHub App credentials.
- Webhook secret.
- Other application-specific settings.

**Important:** Never commit `.env` files, API keys, GitHub private keys, or webhook secrets to GitHub.

### 4. Start PostgreSQL and Redis

```bash
docker compose up -d
```

Check the running containers:

```bash
docker compose ps
```

### 5. Generate Prisma Client

```bash
npm run db:generate --workspace @review-bot/api
```

### 6. Run Database Migrations

```bash
npm run db:migrate --workspace @review-bot/api
```

### 7. Start the Backend API

```bash
npm run dev --workspace @review-bot/api
```

The API runs at:

```text
http://127.0.0.1:3001
```

### 8. Start the Background Worker

Open another terminal in the project directory:

```bash
npm run dev:worker --workspace @review-bot/api
```

### 9. Start the Frontend

Open another terminal:

```bash
npm run dev --workspace @review-bot/web
```

The frontend development server runs at:

```text
http://127.0.0.1:5173
```

---

## GitHub App Integration

ReviewPilot uses a GitHub App to receive Pull Request events and publish review feedback.

To configure live integration:

1. Create a GitHub App in GitHub Developer Settings.
2. Configure the required repository permissions.
3. Subscribe to the required Pull Request and installation events.
4. Configure the webhook URL.
5. Set the webhook secret in the API environment.
6. Install the GitHub App on the repository you want to review.
7. Start the API and background worker.
8. Open or update a Pull Request to trigger the review workflow.

The webhook endpoint must be publicly reachable for GitHub to deliver events. A tunneling service such as ngrok can be used during local development.

Keep GitHub credentials and private keys secure.

---

## Screenshots

### 1. GitHub Pull Request Overview

Shows the ReviewPilot GitHub App integration and Pull Request review activity.

![GitHub Pull Request Overview](docs/Screenshot%202027-01-01%20184428.png)

### 2. Automated Inline Security Finding

ReviewPilot detects unsafe `eval()` usage and publishes a Critical security finding with confidence and a suggested fix.

![ReviewPilot Inline Security Finding](docs/Screenshot%202027-01-01%20184447.png)

### 3. AI Review Summary

Displays the overall risk level, code strength score, AI review status, detected findings, and scanner status.

![ReviewPilot AI Review Summary](docs/Screenshot%202027-01-01%20184506.png)

## Testing and Validation

ReviewPilot includes automated tests and integration validation for its main components.

Validation performed during development included:

- Review engine unit tests.
- API tests.
- Frontend tests.
- Playwright end-to-end tests.
- PostgreSQL and Redis integration tests.
- TypeScript type checking.
- Production build checks.
- GitHub webhook integration.
- Live Pull Request review testing.

A live GitHub Pull Request test demonstrated that ReviewPilot could process a Pull Request, generate a Critical security finding, and publish an inline comment and summary comment to GitHub.

Testing results can vary depending on the environment, external API availability, and configuration.

---

## Current Limitations

ReviewPilot is a portfolio and development-stage project. It should not be considered production-ready.

Known limitations include:

- GitHub Check Run publishing encountered a permissions-related `403 Resource not accessible by integration` error during live testing.
- External security scanners such as Semgrep, Gitleaks, and OSV-Scanner were not executed in the demonstrated live review.
- AI review quality depends on model responses, prompt design, available context, and API availability.
- Groq rate limits can affect AI review execution.
- Production deployment and production-scale reliability have not been verified.
- The generated code strength score is an indicative signal, not a guarantee of code correctness or security.

ReviewPilot's findings should be treated as developer assistance, not a replacement for human code review or dedicated security testing.

---

## Future Improvements

Potential areas for future development include:

- Complete GitHub Check Run integration.
- Integrate and validate external security scanners.
- Improve AI review evaluation and reliability.
- Expand language and framework coverage.
- Improve review context using repository-level information.
- Add stronger production security controls.
- Improve monitoring, observability, and deployment automation.
- Expand dashboard reporting and review analytics.

---

## What I Learned

Building ReviewPilot provided practical experience with:

- Designing a modular TypeScript monorepo.
- Building backend APIs with Fastify.
- Integrating GitHub Apps and webhook events.
- Implementing asynchronous job processing with BullMQ and Redis.
- Working with PostgreSQL and Prisma migrations.
- Integrating LLMs into a code analysis workflow.
- Generating structured code review findings.
- Publishing automated feedback to GitHub Pull Requests.
- Writing unit, integration, and end-to-end tests.
- Debugging real-world integration and permission issues.

---

## Author

**Chandana**

GitHub: [@Chandana-2024](https://github.com/Chandana-2024)

Project Repository: [ReviewPilot AI](https://github.com/Chandana-2024/reviewpilot)

---

## License

Add the appropriate license for this repository if one has been selected. Until then, no open-source license is implied.
