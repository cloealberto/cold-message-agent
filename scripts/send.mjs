import fs from 'node:fs';
import {
  launchBrowser,
  detectBlockOrLogin,
  appendLogRow,
  updateLeadFollowupState,
  recipientMatches,
  addDaysIso,
  sleep,
  randBetween,
  todayIso,
  parseArgs,
} from './lib.mjs';

const args = parseArgs(process.argv);
const inPath = args.in;
const dryRun = Boolean(args['dry-run']);
const followupMode = Boolean(args.followup);

if (!inPath || !fs.existsSync(inPath)) {
  console.error('Missing --in <batch-send.json>');
  process.exit(1);
}

const payload = JSON.parse(fs.readFileSync(inPath, 'utf8'));
const { niche = '', region = '', leads = [] } = payload;

const FB_CHAT_TB_SEL = 'div[role="textbox"][contenteditable="true"][aria-placeholder="Message"], div[role="textbox"][contenteditable="true"][aria-placeholder="Mensagem"], div[role="textbox"][contenteditable="true"][aria-placeholder="Aa"]';
const IG_CHAT_TB_SEL = 'div[role="textbox"][contenteditable="true"]';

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

async function closeAllOpenChats(page, platform) {
  const tbSel = platform === 'facebook' ? FB_CHAT_TB_SEL : IG_CHAT_TB_SEL;
  for (let attempt = 0; attempt < 10; attempt++) {
    const tbs = page.locator(tbSel);
    const tbCount = await tbs.count();
    if (tbCount === 0) return true;

    const closeSel =
      platform === 'facebook'
        ? 'div[aria-label="Close chat"], button[aria-label="Close chat"], div[aria-label="Fechar bate-papo"], button[aria-label="Fechar bate-papo"], div[aria-label="Fechar conversa"], button[aria-label="Fechar conversa"], div[aria-label="Close tab"], button[aria-label="Close tab"]'
        : 'svg[aria-label="Close"], svg[aria-label="Fechar"]';

    const closeBtns = page.locator(closeSel);
    if (await closeBtns.count()) {
      await closeBtns.last().click({ force: true, timeout: 2000 }).catch(() => {});
    } else {
      await tbs.last().click({ force: true, timeout: 2000 }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(600);
  }
  const remaining = await page.locator(tbSel).count();
  return remaining === 0;
}

async function detectInstagramThreadState(page) {
  return page.evaluate(() => {
    const tbs = Array.from(document.querySelectorAll('div[role="textbox"][contenteditable="true"], textarea[placeholder*="Message"], textarea[placeholder*="Mensagem"]'));
    const tb = tbs[tbs.length - 1] || null;
    const hasTextbox = Boolean(tb);
    const bodyText = document.body?.innerText || '';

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
    const restricted = /you can't message|can't receive your message|don't allow new message requests|not everyone can message|não é possível enviar mensagens|não pode receber sua mensagem|não permite novas solicitações|nem todos podem enviar mensagens/i.test(containerText || bodyText);

    let betweenText = '';
    const profileMarker = containerText.match(/(?:ver perfil|view profile)\s*(.*)$/i);
    if (profileMarker) {
      betweenText = profileMarker[1]
        .replace(/(?:mensagem\.\.\.|message\.\.\.|enviar|send)\s*$/i, '')
        .trim();
    }

    const grid = container?.querySelector('div[role="grid"]') || document.querySelector('div[role="grid"]');
    const gridRows = grid
      ? Array.from(grid.querySelectorAll('div[role="row"]')).filter((el) => {
          const t = (el.innerText || '').trim();
          return t.length > 0 && !/^(view profile|ver perfil|instagram|message\.\.\.|mensagem\.\.\.)$/i.test(t);
        }).length
      : 0;

    const cleanedBetween = betweenText
      .replace(/^(?:you're following|você segue|instagram|active now|ativo\(a\) agora)\s*/gi, '')
      .trim();

    const hasPrior = cleanedBetween.length > 0 || gridRows > 0;
    return {
      textboxCount: tbs.length,
      restricted,
      hasTextbox,
      hasPrior,
      headerText: containerText.slice(0, 260),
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

  await closeAllOpenChats(page, 'instagram');

  const msgBtn = page.locator('header div[role="button"], header button').filter({ hasText: /^(Message|Enviar mensagem)$/i }).first();
  if (!(await msgBtn.count())) {
    return { status: 'skipped_dm_restricted', reason: 'no_message_button', followed: false };
  }

  await msgBtn.click();
  await sleep(3500);

  const postClickBlock = await detectBlockOrLogin(page, 'instagram');
  if (postClickBlock) return { status: 'stopped_block', reason: postClickBlock, followed: false };

  const notNow = page.locator('button').filter({ hasText: /^(Not Now|Agora não)$/i }).first();
  if (await notNow.count()) {
    await notNow.click().catch(() => {});
    await sleep(800);
  }

  const threadState = await detectInstagramThreadState(page);

  if (threadState.restricted || !threadState.hasTextbox) {
    await closeAllOpenChats(page, 'instagram');
    return { status: 'skipped_dm_restricted', reason: 'dm_restricted_or_no_input', followed: false };
  }

  // Strict safety check: exactly 1 chat textbox AND header matches target handle
  if (threadState.textboxCount !== 1 || !recipientMatches(threadState.headerText, lead)) {
    await closeAllOpenChats(page, 'instagram');
    return {
      status: 'skipped_recipient_mismatch',
      reason: `tb=${threadState.textboxCount} header=${threadState.headerText.slice(0, 80)}`,
      followed: false,
    };
  }

  // First-touch mode: skip if any prior history exists
  if (!followupMode && threadState.hasPrior) {
    await closeAllOpenChats(page, 'instagram');
    return {
      status: 'skipped_already_messaged',
      reason: `prior_history: ${threadState.priorSnippet || `rows_${threadState.gridRows}`}`,
      followed: false,
    };
  }

  if (dryRun) {
    await closeAllOpenChats(page, 'instagram');
    return {
      status: 'dry_run_ready',
      reason: followupMode ? 'followup_verified_recipient' : 'verified_recipient_no_prior',
      followed: false,
    };
  }

  const followed = followupMode ? false : await clickFollowIfNeeded(page, 'instagram');

  const input = page.locator('div[role="textbox"][contenteditable="true"]').first();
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
    const restricted = /can't receive your message|don't allow new message requests|not everyone can message|não pode receber sua mensagem|não permite novas solicitações|nem todos podem enviar mensagens/i.test(text);
    const failed = /failed to send|falha ao enviar|try again later|tente novamente mais tarde/i.test(text);
    return { sent: text.includes(phrase) && !failed && !restricted, failed, restricted };
  }, firstPhrase);

  await closeAllOpenChats(page, 'instagram');

  if (verified.restricted) {
    return { status: 'skipped_dm_restricted', reason: 'account_blocks_message_requests', followed };
  }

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
  await sleep(3600);

  const postClickBlock = await detectBlockOrLogin(page, 'facebook');
  if (postClickBlock) return { status: 'stopped_block', reason: postClickBlock, followed: false };

  // Find the EXACT Messenger textbox whose aria-label matches lead.displayName/handle
  const matchInfo = await page.evaluate(({ sel, handle, displayName }) => {
    const tbs = Array.from(document.querySelectorAll(sel));
    const h = (handle || '').toLowerCase().replace(/^@/, '').trim();
    const dn = (displayName || '').toLowerCase().trim();
    const words = dn.split(/\s+/).filter((w) => w.length >= 3);

    function matches(text) {
      const hay = (text || '').toLowerCase();
      if (h && !/^\d+$/.test(h) && hay.includes(h)) return true;
      if (dn && hay.includes(dn)) return true;
      if (words.length >= 2 && words.slice(0, 2).every((w) => hay.includes(w))) return true;
      if (words.length === 1 && words[0].length >= 4 && hay.includes(words[0])) return true;
      return false;
    }

    let matchedIdx = -1;
    let matchedAria = '';
    let matchedDialog = null;

    for (let i = 0; i < tbs.length; i++) {
      const tb = tbs[i];
      const aria = (tb.getAttribute('aria-label') || '').trim();
      if (matches(aria)) {
        matchedIdx = i;
        matchedAria = aria;
        let d = tb;
        for (let depth = 0; depth < 14 && d?.parentElement; depth++) {
          const p = d.parentElement;
          const closeBtn = p.querySelector('[aria-label*="Close" i], [aria-label*="Fechar" i]');
          if (closeBtn && p.querySelectorAll(sel).length === 1) {
            d = p;
            break;
          }
          if (p.querySelectorAll(sel).length > 1) break;
          d = p;
        }
        matchedDialog = d;
        break;
      }
    }

    if (matchedIdx < 0) {
      return {
        matchedIdx: -1,
        availableArias: tbs.map((t) => (t.getAttribute('aria-label') || '').trim()),
      };
    }

    const dialogText = (matchedDialog?.innerText || '').replace(/\s+/g, ' ').trim();
    const rows = matchedDialog ? matchedDialog.querySelectorAll('div[role="row"], div[data-scope="messages_table"] div[dir="auto"]') : [];
    const msgs = [];
    for (const r of rows) {
      const t = (r.innerText || '').trim();
      if (
        t.length > 5 &&
        !/^(get started|começar|typically replies|normalmente responde|view profile|ver perfil|escreva uma mensagem|write a message|aa|you're messaging|você está enviando)/i.test(t)
      ) {
        msgs.push(t);
      }
    }
    const hasSentMarker = /\b(you sent|você enviou|replied to you|respondeu)\b/i.test(dialogText);

    return {
      matchedIdx,
      matchedAria,
      hasPrior: msgs.length > 0 || hasSentMarker,
      priorSnippet: (msgs[0] || (hasSentMarker ? 'sent_marker_found' : '')).slice(0, 120),
    };
  }, { sel: FB_CHAT_TB_SEL, handle: lead.handle, displayName: lead.displayName || '' });

  if (matchInfo.matchedIdx < 0) {
    return {
      status: 'skipped_recipient_mismatch',
      reason: `no_matching_chat_box (open: ${JSON.stringify(matchInfo.availableArias || [])})`,
      followed: false,
    };
  }

  const closeMatchedPopup = async () => {
    await page.evaluate(({ sel, idx }) => {
      const tb = document.querySelectorAll(sel)[idx];
      if (!tb) return;
      let d = tb;
      for (let depth = 0; depth < 14 && d?.parentElement; depth++) {
        const p = d.parentElement;
        if (p.querySelectorAll(sel).length > 1) break;
        const btn = p.querySelector('[aria-label*="Close" i], [aria-label*="Fechar" i]');
        if (btn) {
          btn.click();
          return;
        }
        d = p;
      }
    }, { sel: FB_CHAT_TB_SEL, idx: matchInfo.matchedIdx }).catch(() => {});
    await sleep(500);
  };

  if (!followupMode && matchInfo.hasPrior) {
    await closeMatchedPopup();
    return {
      status: 'skipped_already_messaged',
      reason: `prior_history (${matchInfo.matchedAria}): ${matchInfo.priorSnippet}`,
      followed: false,
    };
  }

  if (dryRun) {
    await closeMatchedPopup();
    return {
      status: 'dry_run_ready',
      reason: `${followupMode ? 'followup_' : ''}verified_recipient (${matchInfo.matchedAria})`,
      followed: false,
    };
  }

  const followed = followupMode ? false : await clickFollowIfNeeded(page, 'facebook');

  const input = page.locator(FB_CHAT_TB_SEL).nth(matchInfo.matchedIdx);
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

  await closeMatchedPopup();

  if (verified.failed) {
    return { status: 'stopped_block', reason: 'send_failed_or_block', followed };
  }

  return {
    status: verified.sent ? 'sent' : 'stopped_block',
    reason: verified.sent ? `${matchInfo.matchedAria} (${page.url()})` : 'could_not_verify_sent',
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
      if (followupMode) {
        if (res.status === 'sent') {
          const today = todayIso();
          const sentNum = Number(lead.nextFollowupNumber || 1);
          const nextStage = sentNum >= 2 ? 'done' : '1';
          const nextDate = sentNum >= 2 ? '' : addDaysIso(today, 4);
          updateLeadFollowupState(lead.platform, lead.handle, {
            followup_stage: nextStage,
            last_contact_date: today,
            next_followup_date: nextDate,
            message_sent: lead.message,
          });
        }
      } else {
        appendLogRow({
          date: todayIso(),
          niche,
          region,
          platform: lead.platform,
          handle_or_page: lead.handle,
          display_name: lead.displayName || '',
          profile_url: lead.profileUrl,
          location: lead.location || '',
          status: res.status,
          website_found: '',
          hook_used: lead.hookUsed || '',
          message_sent: res.status === 'sent' ? lead.message : '',
        });
      }
    }

    results.push({
      handle: lead.handle,
      platform: lead.platform,
      status: res.status,
      followed: res.followed,
      followupNumber: followupMode ? Number(lead.nextFollowupNumber || 1) : 0,
      reason: res.reason,
    });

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
    followupMode,
    sentCount: results.filter((r) => r.status === 'sent').length,
    stoppedBlock,
    results,
  }, null, 2));

  if (stoppedBlock) process.exitCode = 2;
} finally {
  await context.close();
}
