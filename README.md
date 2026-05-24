# QA Automation Loop

A command-line tool that writes and runs Playwright tests from plain English descriptions, retries on failure to filter out flaky tests, and files a Jira bug ticket when a real failure is confirmed.

## What It Does

Describe what you want to test — Claude writes the Playwright script and runs it. If the test fails, the tool retries up to 3 times automatically. If it fails all 3 attempts, it shows you the error and screenshot and asks whether it's a real bug before filing anything in Jira.

**Key features:**
- Natural language → runnable Playwright test script
- Cross-browser support: Chromium, Firefox, WebKit
- Automatic retry logic (3 attempts) to filter flaky test failures
- Failure screenshot capture
- Human confirmation before any Jira ticket is filed
- Generates a structured bug ticket from the failure evidence (error output + screenshot)
- Pushes directly to Jira with screenshot attached

## How the Loop Works

```
Describe test → Claude writes script → Run
                                         ↓
                                      Pass? → Done
                                         ↓
                                      Fail → Retry (up to 3x)
                                         ↓
                                  Still failing?
                                         ↓
                             Show error + screenshot
                                         ↓
                              Is this a real bug?
                               ↙              ↘
                              No              Yes
                               ↓               ↓
                     No ticket filed    Generate + push Jira ticket
                                        with screenshot attached
```

## Requirements

- Node.js v18+
- Anthropic API key
- Jira account with API token (optional — only needed if filing tickets)

## Setup

**1. Clone the repo**
```bash
git clone https://github.com/garretcraig/qa-automation-loop.git
cd qa-automation-loop
```

**2. Install dependencies**
```bash
npm install
```

**3. Install browsers**
```bash
npx playwright install
```

**4. Create a `.env` file** (copy from `.env.example`)
```
ANTHROPIC_API_KEY=your_anthropic_api_key_here
JIRA_URL=https://your-company.atlassian.net
JIRA_EMAIL=your@email.com
JIRA_API_TOKEN=your_jira_api_token_here
JIRA_PROJECT_KEY=YOUR_PROJECT_KEY
```

Jira variables are only required if you plan to file bug tickets.

**5. Run**
```bash
node index.js
```

## Notes

- The severity field maps to `customfield_10096` in Jira. Update this in `index.js` if your instance uses a different field ID.
- Generated test scripts are saved to `tests/` with a timestamp so you can rerun or modify them.
- Failure screenshots are saved to `screenshots/failure.png` and overwritten on each run.

## Tech Stack

Node.js · Claude API (Anthropic) · Playwright · Jira REST API v3
