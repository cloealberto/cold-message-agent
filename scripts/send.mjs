import fs from 'node:fs';
import {
  launchBrowser,
  detectBlockOrLogin,
  appendLogRow,
  sleep,
  randBetween,
  todayIso,
  parseArgs,
} from './lib.mjs';

const args = parseArgs(process.argv);
const inPath = args.in;
const dryRun = Boolean(args['dry-run']);
if (!inPath || !fs.existsSync(inPath)) {
  console.error('Missing --in <batch-send.json>');
  process.exit(1);
}

const payload = JSON.parse(fs.readFileSync(inPath, 'utf8'));
const { niche = '', region = '', leads = [] } = payload;

async function typeMultiline(page, locator, text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      await locator.type(lines[i], { delay: 18 });
    }
    if (i < lines.length - 1) {
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
    }
  }
}

async function detectInstagramPriorMessages(page) {
  return page.evaluate(() => {
    const tb = document.querySelector('div[role="textbox"][contenteditable="true"], textarea[placeholder*="Message"], textarea[placeholder*="Mensagem"]');
    const hasTextbox = Boolean(tb);
    const bodyText = document.body?.innerText || '';

    // Walk up from textbox to isolate the chat drawer or Direct thread container
    let container = tb;
    for (let i = 0; i < 12 && container?.parentElement; i++) {
      const p = container.parentElement;
      const t = p.innerText || '';
      if (/ver perfil|view profile/i.test(t) || p.querySelector('div[role="grid"]')) {
        container = p;
        break;
      }
      container = p;
    }

    const containerText = (container?.innerText || '').replace(/\s+/g, ' ').trim();
    const restricted = /you can't message|can't receive your message|not everyone can message|não é possível enviar mensagens|não pode receber sua mensagem/i.test(containerText || bodyText);

    // Check 1: text between "Ver perfil" / "View profile" and "Mensagem..." / "Message..." in floating mini-chat or Direct
    let betweenText = '';
    const profileMarker = containerText.match(/(?:ver perfil|view profile)\s*(.*)$/i);
    if (profileMarker) {
      betweenText = profileMarker[1]
        .replace(/(?:mensagem\.\.\.|message\.\.\.|enviar|send)\s*$/i, '')
        .trim();
    }

    // Check 2: full /direct/t/ grid rows if present
    const grid = container?.querySelector('div[role="grid"]') || document.querySelector('div[role="grid"]');
    const gridRows = grid
      ? Array.from(grid.querySelectorAll('div[role="row"]')).filter((el) => {
          const t = (el.innerText || '').trim();
          return t.length > 0 && !/^(view profile|ver perfil|instagram|message\.\.\.|mensagem\.\.\.)$/i.test(t);
        }).length
      : 0;

    // Ignore harmless empty-state helper notices if any, otherwise any text/timestamp means prior history
    const cleanedBetween = betweenText
      .replace(/^(?:you're following|você segue|instagram|active now|ativo\(a\) agora)\s*/gi, '')
      .trim();

    const hasPrior = cleanedBetween.length > 0 || gridRows > 0;
    return {
      restricted,
      hasTextbox,
      hasPrior,
      priorSnippet: cleanedBetween.slice(0, 120),
      gridRows,
    };
  });
}

async function clickFollowIfNeeded(page, platform) {
  if (platform === 'instagram') {
    const followBtn = page
      .locator('header button, header div[role="button"]')
      .filter({ hasText: /^(Follow|Seguir)$/i })
      .first();
    if (await followBtn.count()) {
      await followBtn.click({ timeout: 4000 }).catch(() => {});
      await sleep(randBetween(900, 1400));
      return true;
    }
    return false;
  }

  // Facebook Page: click Follow / Seguir (never unfollow if already Following / Seguindo)
  const fbFollow = page
    .locator('div[role="button"], button')
    .filter({ hasText: /^(Follow|Seguir)$/i })
    .first();
  if (await fbFollow.count()) {
    await fbFollow.click({ timeout: 4000 }).catch(() => {});
    await sleep(randBetween(900, 1400));
    return true;
  }
  return false;
}

async function sendInstagramDm(page, lead) {
  await page.goto(lead.profileUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(1600, 2300));

  const block = await detectBlockOrLogin(page, 'instagram');
  if (block) return { status: 'stopped_block', reason: block, followed: false };

  const msgBtn = page.locator('header div[role="button"], header button').filter({ hasText: /^(Message|Enviar mensagem)$/i }).first();
  if (!(await msgBtn.count())) {
    return { status: 'skipped_dm_restricted', reason: 'no_message_button', followed: false };
  }

  await msgBtn.click();
  await sleep(3500);

  const postClickBlock = await detectBlockOrLogin(page, 'instagram');
  if (postClickBlock) return { status: 'stopped_block', reason: postClickBlock, followed: false };

  // Dismiss "Turn on Notifications" / "Agora não" modal if present
  const notNow = page.locator('button').filter({ hasText: /^(Not Now|Agora não)$/i }).first();
  if (await notNow.count()) {
    await notNow.click().catch(() => {});
    await sleep(800);
  }

  // Bulletproof duplicate check BEFORE following or sending
  const threadState = await detectInstagramPriorMessages(page);

  if (threadState.restricted || !threadState.hasTextbox) {
    return { status: 'skipped_dm_restricted', reason: 'dm_restricted_or_no_input', followed: false };
  }

  if (threadState.hasPrior) {
    return {
      status: 'skipped_already_messaged',
      reason: `prior_history: ${threadState.priorSnippet || `rows_${threadState.gridRows}`}`,
      followed: false,
    };
  }

  if (dryRun) {
    return { status: 'dry_run_ready', reason: 'no_prior_messages', followed: false };
  }

  // Follow the profile BEFORE sending the DM
  const followed = await clickFollowIfNeeded(page, 'instagram');

  const input = page.locator('div[role="textbox"][contenteditable="true"]').last();
  await input.click();
  await sleep(400);
  await typeMultiline(page, input, lead.message);
  await sleep(500);
  await page.keyboard.press('Enter');
  await sleep(2500);

  const afterBlock = await detectBlockOrLogin(page, 'instagram');
  if (afterBlock) return { status: 'stopped_block', reason: afterBlock, followed };

  const firstPhrase = lead.message.split('\n')[0].slice(0, 32);
  const verified = await page.evaluate((phrase) => {
    const text = document.body?.innerText || '';
    const failed = /failed to send|falha ao enviar|try again later|tente novamente mais tarde/i.test(text);
    return { sent: text.includes(phrase) && !failed, failed };
  }, firstPhrase);

  if (verified.failed) {
    return { status: 'stopped_block', reason: 'send_failed_or_rate_limit', followed };
  }

  return {
    status: verified.sent ? 'sent' : 'stopped_block',
    reason: verified.sent ? page.url() : 'could_not_verify_sent',
    followed,
  };
}

async function sendFacebookDm(page, lead) {
  await page.goto(lead.profileUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(1800, 2600));

  const block = await detectBlockOrLogin(page, 'facebook');
  if (block) return { status: 'stopped_block', reason: block, followed: false };

  const msgBtn = page.locator('div[role="button"], a[role="button"], button').filter({ hasText: /^(Message|Enviar mensagem)$/i }).first();
  if (!(await msgBtn.count())) {
    return { status: 'skipped_dm_restricted', reason: 'no_message_button', followed: false };
  }

  await msgBtn.click();
  await sleep(3400);

  const postClickBlock = await detectBlockOrLogin(page, 'facebook');
  if (postClickBlock) return { status: 'stopped_block', reason: postClickBlock, followed: false };

  const input = page.locator('div[role="textbox"][contenteditable="true"]').last();
  if (!(await input.count())) {
    return { status: 'skipped_dm_restricted', reason: 'no_messenger_input', followed: false };
  }

  // Duplicate check BEFORE following or sending
  const priorCheck = await page.evaluate(() => {
    const tb = document.querySelector('div[role="textbox"][contenteditable="true"]');
    let dialog = tb;
    for (let i = 0; i < 12 && dialog?.parentElement; i++) {
      const p = dialog.parentElement;
      if (p.getAttribute('role') === 'dialog' || p.querySelector('div[role="grid"]') || p.querySelector('div[aria-label*="Mensagens"], div[aria-label*="Messages"]')) {
        dialog = p;
        break;
      }
      dialog = p;
    }
    if (!dialog) return { hasPrior: false, snippet: '' };
    const rows = dialog.querySelectorAll('div[role="row"], div[data-scope="messages_table"] div[dir="auto"]');
    const msgs = [];
    for (const r of rows) {
      const t = (r.innerText || '').trim();
      if (
        t.length > 5 &&
        !/^(get started|começar|typically replies|normalmente responde|view profile|ver perfil|escreva uma mensagem|write a message|aa)$/i.test(t)
      ) {
        msgs.push(t);
      }
    }
    return { hasPrior: msgs.length > 0, snippet: (msgs[0] || '').slice(0, 120) };
  });

  if (priorCheck.hasPrior) {
    return {
      status: 'skipped_already_messaged',
      reason: `prior_history: ${priorCheck.snippet}`,
      followed: false,
    };
  }

  if (dryRun) {
    return { status: 'dry_run_ready', reason: 'no_prior_messages', followed: false };
  }

  // Follow the Page BEFORE sending the DM
  const followed = await clickFollowIfNeeded(page, 'facebook');

  await input.click();
  await sleep(400);
  await typeMultiline(page, input, lead.message);
  await sleep(500);
  await page.keyboard.press('Enter');
  await sleep(2500);

  const afterBlock = await detectBlockOrLogin(page, 'facebook');
  if (afterBlock) return { status: 'stopped_block', reason: afterBlock, followed };

  const firstPhrase = lead.message.split('\n')[0].slice(0, 32);
  const verified = await page.evaluate((phrase) => {
    const text = document.body?.innerText || '';
    const failed = /couldn't send|não foi possível enviar|temporarily blocked/i.test(text);
    return { sent: text.includes(phrase) && !failed, failed };
  }, firstPhrase);

  if (verified.failed) {
    return { status: 'stopped_block', reason: 'send_failed_or_block', followed };
  }

  return {
    status: verified.sent ? 'sent' : 'stopped_block',
    reason: verified.sent ? page.url() : 'could_not_verify_sent',
    followed,
  };
}

const context = await launchBrowser();
const results = [];
let stoppedBlock = null;

try {
  const page = context.pages()[0] || (await context.newPage());

  for (let i = 0; i < leads.length; i++) {
    const lead = leads[i];
    const res = lead.platform === 'facebook'
      ? await sendFacebookDm(page, lead)
      : await sendInstagramDm(page, lead);

    if (!dryRun) {
      appendLogRow({
        date: todayIso(),
        niche,
        region,
        platform: lead.platform,
        handle_or_page: lead.handle,
        profile_url: lead.profileUrl,
        location: lead.location || '',
        status: res.status,
        website_found: '',
        hook_used: lead.hookUsed || '',
        message_sent: res.status === 'sent' ? lead.message : '',
      });
    }

    results.push({ handle: lead.handle, platform: lead.platform, status: res.status, followed: res.followed, reason: res.reason });

    if (res.status === 'stopped_block') {
      stoppedBlock = { handle: lead.handle, platform: lead.platform, reason: res.reason };
      break;
    }

    if (i < leads.length - 1) {
      await sleep(dryRun ? 1000 : randBetween(4000, 7000));
    }
  }

  console.log(JSON.stringify({
    dryRun,
    sentCount: results.filter((r) => r.status === 'sent').length,
    stoppedBlock,
    results,
  }, null, 2));

  if (stoppedBlock) process.exitCode = 2;
} finally {
  await context.close();
}
