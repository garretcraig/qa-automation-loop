const Anthropic = require('@anthropic-ai/sdk');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const client = new Anthropic();
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const JIRA_HOST        = (process.env.JIRA_URL || '').replace('https://', '').replace('http://', '');
const JIRA_PROJECT_KEY = process.env.JIRA_PROJECT_KEY || '';

function ask(question) {
  return new Promise(resolve => rl.question(question, resolve));
}

const BROWSERS      = { '1': 'chromium', '2': 'firefox', '3': 'webkit' };
const BROWSER_NAMES = { 'chromium': 'Chromium', 'firefox': 'Firefox', 'webkit': 'WebKit (Safari)' };

// ─── Run test with retry logic ───────────────────────────────────────────────

async function runWithRetry(scriptPath, maxAttempts = 3) {
  let lastOutput = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`Attempt ${attempt} of ${maxAttempts}...`);

    const result = spawnSync('node', [scriptPath], { encoding: 'utf8' });

    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    lastOutput = result.stderr || result.stdout || 'No output captured.';

    if (result.status === 0) {
      if (attempt > 1) {
        console.log(`\n⚠ Passed on attempt ${attempt} — this test may be flaky.`);
      }
      return { passed: true, attempt };
    }

    if (attempt < maxAttempts) {
      console.log(`\nFailed — retrying in 2 seconds...\n`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  return { passed: false, errorOutput: lastOutput };
}

// ─── Jira: ADF formatter ─────────────────────────────────────────────────────

function textToADF(text) {
  const lines    = text.split('\n');
  const content  = [];
  let i          = 0;
  let inMetadata = true;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed || trimmed === '---') { i++; continue; }

    if (inMetadata) {
      if (/^\*\*(Title|Type|Priority|Severity|Software Component):\*\*/.test(trimmed)) {
        i++; continue;
      }
      inMetadata = false;
    }

    if (/^\*\*[^*:]+\*\*$/.test(trimmed)) {
      content.push({ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: trimmed.replace(/\*\*/g, '') }] });
      i++; continue;
    }

    if (/^[-•]\s/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-•]\s/.test(lines[i].trim())) {
        items.push({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: lines[i].trim().replace(/^[-•]\s/, '').replace(/\*\*/g, '') }] }] });
        i++;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }

    if (/^\d+\.\s/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s/.test(lines[i].trim())) {
        items.push({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: lines[i].trim().replace(/^\d+\.\s/, '').replace(/\*\*/g, '') }] }] });
        i++;
      }
      content.push({ type: 'orderedList', content: items });
      continue;
    }

    const clean = trimmed.replace(/\*\*/g, '');
    if (clean) content.push({ type: 'paragraph', content: [{ type: 'text', text: clean }] });
    i++;
  }

  return { type: 'doc', version: 1, content: content.length ? content : [{ type: 'paragraph', content: [{ type: 'text', text: text }] }] };
}

// ─── Jira: push ticket ───────────────────────────────────────────────────────

async function pushToJira(ticketText) {
  const titleMatch    = ticketText.match(/\*\*Title:\*\*\s*(.+)/);
  const summary       = titleMatch ? titleMatch[1].trim() : 'Automated test failure';
  const priorityMatch = ticketText.match(/\*\*Priority:\*\*\s*(.+)/);
  const priority      = priorityMatch ? priorityMatch[1].trim() : 'High';
  const severityMatch = ticketText.match(/\*\*Severity:\*\*\s*(.+)/);
  const severity      = severityMatch ? severityMatch[1].trim() : null;

  const fields = {
    project:     { key: JIRA_PROJECT_KEY },
    summary,
    issuetype:   { name: 'Bug' },
    priority:    { name: priority },
    description: textToADF(ticketText)
  };

  if (severity) fields.customfield_10096 = { value: severity };

  const body = JSON.stringify({ fields });
  const auth = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64');

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: JIRA_HOST,
      path:     '/rest/api/3/issue',
      method:   'POST',
      headers: {
        'Authorization':  'Basic ' + auth,
        'Accept':         'application/json',
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const result = JSON.parse(d);
          result.key ? resolve(result.key) : reject(new Error(d));
        } catch { reject(new Error(d)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ─── Jira: attach file ───────────────────────────────────────────────────────

async function attachFileToJira(issueKey, filePath) {
  const fileData = fs.readFileSync(filePath);
  const filename  = path.basename(filePath);
  const boundary  = '----FormBoundary' + Date.now();
  const header    = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const footer    = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body      = Buffer.concat([header, fileData, footer]);
  const auth      = Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString('base64');

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: JIRA_HOST,
      path:     `/rest/api/3/issue/${issueKey}/attachments`,
      method:   'POST',
      headers: {
        'Authorization':     'Basic ' + auth,
        'X-Atlassian-Token': 'no-check',
        'Content-Type':      `multipart/form-data; boundary=${boundary}`,
        'Content-Length':    body.length
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => res.statusCode < 300 ? resolve() : reject(new Error(`Status ${res.statusCode}: ${d}`)));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ─── Generate bug ticket from failure ────────────────────────────────────────

async function generateBugTicket(url, testDescription, errorOutput) {
  const screenshotPath = path.resolve('screenshots', 'failure.png');
  const messageContent = [];

  if (fs.existsSync(screenshotPath)) {
    messageContent.push({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: fs.readFileSync(screenshotPath).toString('base64') }
    });
  }

  messageContent.push({
    type: 'text',
    text: `A Playwright automated test failed after 3 attempts.\n\nURL tested: ${url}\nTest description: ${testDescription}\nError output:\n${errorOutput}`
  });

  const response = await client.messages.create({
    model:      'claude-sonnet-4-6',
    max_tokens: 2048,
    system: `You are an expert QA Engineer. Generate a Jira bug ticket from an automated Playwright test failure.

Use this structure exactly:
**Title:** [Product/App]: [Page/Feature]: [Brief Description].
**Type:** Bug
**Priority:** [Highest/High/Medium/Low/Lowest]
**Severity:** [Blocker/Critical/Major/Minor/Trivial]
**Software Component:** [UI / Layout | Functional | Performance | Authentication | Navigation | Data / API | Stability / Crash | Accessibility]

**Summary**
[Single sentence describing the broken behavior]

**Preconditions**
- Automated Playwright test environment
- URL: ${url}

**Steps to Reproduce**
1. Navigate to ${url}
2. [Steps derived from the test description]

**Actual Results**
- [What the test found — use the error output]

**Expected Results**
- [What should have happened based on the test description]

**Technical Notes for Triage**
- Detected by automated Playwright test after 3 attempts
- [Any relevant error details from the output]

OUTPUT: Return only the formatted ticket. No explanation.`,
    messages: [{ role: 'user', content: messageContent }]
  });

  return response.content[0].text;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║        QA Automation Loop  v1.0              ║');
  console.log('╚══════════════════════════════════════════════╝\n');

  // ── URL ──
  const url = (await ask('URL to test:\n> ')).trim();

  // ── Browser ──
  console.log('\nBrowser:');
  console.log('  1. Chromium');
  console.log('  2. Firefox');
  console.log('  3. WebKit (Safari)');
  const browserChoice = (await ask('\nChoose (1-3):\n> ')).trim();
  const browser       = BROWSERS[browserChoice] || 'chromium';
  console.log(`\n→ Using: ${BROWSER_NAMES[browser]}\n`);

  // ── Headless ──
  const showWindow = (await ask('Show browser window while running? (y/n):\n> ')).trim().toLowerCase();
  const headless   = showWindow !== 'y';

  // ── Test description ──
  const description = await ask('\nDescribe what to test:\n> ');

  console.log('\nGenerating test script...\n');

  // ── Generate script via Claude ──
  const response = await client.messages.create({
    model:      'claude-sonnet-4-6',
    max_tokens: 2048,
    system: `You are an expert QA automation engineer. Generate a complete, runnable Playwright Node.js script.

REQUIREMENTS:
- Use vanilla Playwright (NOT @playwright/test)
- First line: const { ${browser} } = require('playwright');
- Launch options: { headless: ${headless} }
- Navigate to the provided URL as the first action
- Add page.waitForLoadState('networkidle') after navigation
- Implement exactly what the user describes
- Use robust selectors: prefer getByRole, getByText, getByLabel over CSS classes
- Wrap everything in try/catch
- On failure: create screenshots folder if needed, save screenshot to screenshots/failure.png, log the error message, close browser, call process.exit(1)
- On success: log "✓ PASS: [brief description]", close browser, call process.exit(0)
- Close the browser in BOTH success and failure paths

OUTPUT: Return ONLY raw JavaScript. No markdown, no code fences, no explanation.`,
    messages: [{ role: 'user', content: `URL: ${url}\n\nTest: ${description}` }]
  });

  const input  = response.usage.input_tokens;
  const output = response.usage.output_tokens;
  let totalCost = (input / 1_000_000 * 3.00) + (output / 1_000_000 * 15.00);

  let script = response.content[0].text
    .replace(/^```(?:javascript|js)?\n?/m, '')
    .replace(/\n?```$/m, '')
    .trim();

  // Guarantee the script uses the exact URL the user provided
  script = script.replace(/page\.goto\((['"`])([^'"`]*)\1\)/, `page.goto('${url}')`);

  // ── Save script ──
  const testsDir = path.resolve('tests');
  if (!fs.existsSync(testsDir)) fs.mkdirSync(testsDir);
  const screenshotsDir = path.resolve('screenshots');
  if (!fs.existsSync(screenshotsDir)) fs.mkdirSync(screenshotsDir);

  const timestamp  = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const scriptPath = path.join(testsDir, `test-${timestamp}.js`);
  fs.writeFileSync(scriptPath, script);

  console.log('─'.repeat(60));
  console.log(script);
  console.log('─'.repeat(60));
  console.log(`\n[Generation cost: $${totalCost.toFixed(6)}]`);
  console.log(`Script saved: ${scriptPath}\n`);

  // ── Run? ──
  const runChoice = (await ask('Run this test? (y/n):\n> ')).trim().toLowerCase();
  if (runChoice !== 'y') {
    console.log(`\nRun it anytime with: node ${scriptPath}`);
    rl.close();
    return;
  }

  console.log('\nRunning test...\n');
  const { passed, attempt, errorOutput } = await runWithRetry(scriptPath);

  if (passed) {
    console.log('\n✓ Test passed.\n');
    rl.close();
    return;
  }

  // ── All retries failed ──
  console.log('\n✗ Test failed after 3 attempts.\n');

  const failShot = path.join(screenshotsDir, 'failure.png');
  if (fs.existsSync(failShot)) {
    console.log(`Screenshot captured: screenshots/failure.png`);
  }

  const isBug = (await ask('\nIs this a real bug? (y/n):\n> ')).trim().toLowerCase();
  if (isBug !== 'y') {
    console.log('\nNo ticket filed. Check the script for flakiness issues.');
    rl.close();
    return;
  }

  // ── Generate and push Jira ticket ──
  console.log('\nGenerating bug ticket...\n');
  const ticketText = await generateBugTicket(url, description, errorOutput || '');

  const ticketCost = (200 / 1_000_000 * 3.00) + (ticketText.length / 4 / 1_000_000 * 15.00);
  totalCost += ticketCost;

  console.log('─'.repeat(60));
  console.log(ticketText);
  console.log('─'.repeat(60));
  console.log(`\n[Total cost: $${totalCost.toFixed(6)}]`);

  const pushChoice = (await ask('\nPush to Jira? (y/n):\n> ')).trim().toLowerCase();
  if (pushChoice === 'y') {
    try {
      console.log('Creating Jira issue...');
      const issueKey = await pushToJira(ticketText);
      console.log(`\n✓ Created: ${issueKey}`);
      console.log(`  ${process.env.JIRA_URL}/browse/${issueKey}`);

      if (fs.existsSync(failShot)) {
        try {
          console.log('Attaching screenshot...');
          await attachFileToJira(issueKey, failShot);
          console.log('✓ Screenshot attached.');
        } catch (err) {
          console.log('✗ Attachment failed:', err.message);
        }
      }
    } catch (err) {
      console.log('\n✗ Jira push failed:', err.message);
    }
  }

  console.log('\nDone!');
  rl.close();
}

main().catch(console.error);
