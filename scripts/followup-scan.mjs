import fs from 'node:fs';
import path from 'node:path';
import {
  launchBrowser,
  detectBlockOrLogin,
  readLogRows,
  updateLeadFollowupState,
  isLikelyAutoReply,
  recipientMatches,
  sleep,
  randBetween,
  todayIso,
  parseArgs,
} from './lib.mjs';

const args = parseArgs(process.argv);
const targetDate = args.date || todayIso();
const platformFilter = (args.platform || 'all').toLowerCase();
const maxLeads = Number(args.max || 20);
const dryRun = Boolean(args['dry-run']);
const handlesFilter = args.handles
  ? new Set(args.handles.split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))
  : null;
const outPath = args.out || path.join('.tmp', 'followup-scan.json');

const FB_CHAT_TB_SEL = 'div[role="textbox"][contenteditable="true"][aria-placeholder="Message"], div[role="textbox"][contenteditable="true"][aria-placeholder="Mensagem"], div[role="textbox"][contenteditable="true"][aria-placeholder="Aa"]';
const IG_CHAT_TB_SEL = 'div[role="textbox"][contenteditable="true"]';

function extractAfterLastSent(threadText, lastSentMessage) {
  const normThread = (threadText || '').replace(/\s+/g, ' ').trim();
  const normSent = (lastSentMessage || '').replace(/\s+/g, ' ').trim();
  if (!normSent) return { foundOurMsg: false, afterText: normThread };

  // Try matching the last 36 chars (most reliable anchor at end of our message), then first 36 chars
  const tailAnchor = normSent.slice(-36).trim();
  const headAnchor = normSent.slice(0, 36).trim();

  let idx = normThread.lastIndexOf(tailAnchor);
  if (idx >= 0) {
    const after = normThread.slice(idx + tailAnchor.length).trim();
    return { foundOurMsg: true, afterText: cleanThreadTail(after) };
  }
  idx = normThread.lastIndexOf(headAnchor);
  if (idx >= 0) {
    const after = normThread.slice(idx + normSent.length).trim();
    return { foundOurMsg: true, afterText: cleanThreadTail(after) };
  }
  return { foundOurMsg: false, afterText: cleanThreadTail(normThread) };
}

function cleanThreadTail(text) {
  return (text || '')
    .replace(/(?:compose\s+)?(?:write to|escrever para)\s+.*$/i, '')
    .replace(/(?:mensagem\.\.\.|message\.\.\.|enviar|send|seen|visto|visualizado|delivered|entregue|sent\s+\d+\w*\s+ago|enviada?\s+há.*|enter|aa)\s*$/gi, '')
    .replace(/^(?:seen|visto|visualizado|delivered|entregue|sent|enviada?)\s*/gi, '')
    .replace(/^\d{1,2}:\d{2}\s*(?:AM|PM)?\s*/i, '')
    .trim();
}

function classifyActivity({ foundOurMsg, afterText, hasUserManualReplyAfter, rawSnippet }) {
  if (!foundOurMsg) {
    return { bucket: 'needs_human_review', reason: 'could_not_locate_our_last_message', afterText, rawSnippet };
  }
  if (/nem todos podem enviar mensagens|not everyone can message|invite sent|convite enviado/i.test(afterText)) {
    return { bucket: 'skipped_dm_restricted', reason: 'invite_pending_or_dm_restricted', afterText, rawSnippet };
  }
  if (!afterText || afterText.length < 2) {
    return { bucket: 'ready_silent', reason: 'no_reply_since_last_dm', afterText: '', rawSnippet };
  }
  if (hasUserManualReplyAfter) {
    return { bucket: 'done_user_replied', reason: 'user_already_replied_manually', afterText, rawSnippet };
  }
  if (isLikelyAutoReply(afterText)) {
    return { bucket: 'ready_auto_reply', reason: 'generic_auto_reply_only', afterText, rawSnippet };
  }
  return { bucket: 'needs_human_review', reason: 'human_reply_detected_awaiting_user', afterText, rawSnippet };
}

async function closeIgChat(page) {
  for (let i = 0; i < 4; i++) {
    if ((await page.locator(IG_CHAT_TB_SEL).count()) === 0) break;
    const btn = page.locator('svg[aria-label="Close"], svg[aria-label="Fechar"]').last();
    if (await btn.count()) {
      await btn.click({ force: true, timeout: 2000 }).catch(() => {});
      await sleep(400);
    } else {
      break;
    }
  }
}

async function inspectIgThread(page, lead) {
  await page.goto(lead.profile_url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(1500, 2200));

  const block = await detectBlockOrLogin(page, 'instagram');
  if (block) return { block };

  await closeIgChat(page);

  const msgBtn = page.locator('header div[role="button"], header button').filter({ hasText: /^(Message|Enviar mensagem)$/i }).first();
  if (!(await msgBtn.count())) {
    return { bucket: 'skipped_dm_restricted', reason: 'no_message_button' };
  }

  await msgBtn.click();
  await sleep(3200);

  const postBlock = await detectBlockOrLogin(page, 'instagram');
  if (postBlock) return { block: postBlock };

  const notNow = page.locator('button').filter({ hasText: /^(Not Now|Agora não)$/i }).first();
  if (await notNow.count()) {
    await notNow.click().catch(() => {});
    await sleep(600);
  }

  const data = await page.evaluate(() => {
    const tbs = Array.from(document.querySelectorAll('div[role="textbox"][contenteditable="true"]'));
    const tb = tbs[tbs.length - 1] || null;
    if (!tb) return { hasTextbox: false, textboxCount: 0, text: '' };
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
    const text = (container?.innerText || '').replace(/\s+/g, ' ').trim();
    return { hasTextbox: true, textboxCount: tbs.length, text };
  });

  await closeIgChat(page);

  if (!data.hasTextbox || data.textboxCount !== 1 || !recipientMatches(data.text.slice(0, 260), lead)) {
    return { bucket: 'needs_human_review', reason: `recipient_mismatch_or_no_chat (tb=${data.textboxCount})`, rawSnippet: data.text.slice(0, 220) };
  }

  const { foundOurMsg, afterText } = extractAfterLastSent(data.text, lead.message_sent);
  const hasUserManualReplyAfter = /\b(you sent|você enviou)\b/i.test(afterText);

  return classifyActivity({
    foundOurMsg,
    afterText,
    hasUserManualReplyAfter,
    rawSnippet: data.text.slice(-360),
  });
}

async function inspectFbThread(page, lead) {
  await page.goto(lead.profile_url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await sleep(randBetween(1800, 2600));

  const block = await detectBlockOrLogin(page, 'facebook');
  if (block) return { block };

  // Resolve display name from page title if not yet stored in CSV
  let displayName = lead.display_name || '';
  if (!displayName) {
    displayName = await page.evaluate(() => {
      const t = (document.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*\|\s*Facebook.*$/i, '').trim();
      return /^facebook$/i.test(t) ? '' : t;
    });
  }

  const msgBtn = page.locator('div[role="button"], a[role="button"], button').filter({ hasText: /^(Message|Enviar mensagem)$/i }).first();
  if (!(await msgBtn.count())) {
    return { bucket: 'skipped_dm_restricted', reason: 'no_message_button' };
  }

  await msgBtn.click();
  await sleep(3400);

  const postBlock = await detectBlockOrLogin(page, 'facebook');
  if (postBlock) return { block: postBlock };

  const matchInfo = await page.evaluate(({ sel, handle, dn }) => {
    const tbs = Array.from(document.querySelectorAll(sel));
    const h = (handle || '').toLowerCase().replace(/^@/, '').trim();
    const dLow = (dn || '').toLowerCase().trim();
    const words = dLow.split(/\s+/).filter((w) => w.length >= 3);

    function matches(text) {
      const hay = (text || '').toLowerCase();
      if (h && !/^\d+$/.test(h) && hay.includes(h)) return true;
      if (dLow && hay.includes(dLow)) return true;
      if (words.length >= 2 && words.slice(0, 2).every((w) => hay.includes(w))) return true;
      if (words.length === 1 && words[0].length >= 4 && hay.includes(words[0])) return true;
      return false;
    }

    for (let i = 0; i < tbs.length; i++) {
      const tb = tbs[i];
      const aria = (tb.getAttribute('aria-label') || '').trim();
      if (matches(aria)) {
        let d = tb;
        for (let depth = 0; depth < 14 && d?.parentElement; depth++) {
          const p = d.parentElement;
          if (p.querySelectorAll(sel).length > 1) break;
          const closeBtn = p.querySelector('[aria-label*="Close" i], [aria-label*="Fechar" i]');
          if (closeBtn) {
            d = p;
            break;
          }
          d = p;
        }
        return {
          matchedIdx: i,
          matchedAria: aria,
          dialogText: (d?.innerText || '').replace(/\s+/g, ' ').trim(),
        };
      }
    }
    return { matchedIdx: -1, availableArias: tbs.map((t) => (t.getAttribute('aria-label') || '').trim()) };
  }, { sel: FB_CHAT_TB_SEL, handle: lead.handle_or_page, dn: displayName });

  if (matchInfo.matchedIdx < 0) {
    return {
      bucket: 'needs_human_review',
      reason: `no_matching_fb_chat (open: ${JSON.stringify(matchInfo.availableArias || [])})`,
    };
  }

  // Close ONLY the matched popup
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
  await sleep(400);

  const { foundOurMsg, afterText } = extractAfterLastSent(matchInfo.dialogText, lead.message_sent);
  const hasUserManualReplyAfter = /\b(you sent|você enviou)\b/i.test(afterText);

  return {
    resolvedDisplayName: displayName,
    matchedAria: matchInfo.matchedAria,
    ...classifyActivity({
      foundOurMsg,
      afterText,
      hasUserManualReplyAfter,
      rawSnippet: matchInfo.dialogText.slice(-360),
    }),
  };
}

const rows = readLogRows();
const dueLeads = rows.filter((r) => {
  if (r.status !== 'sent') return false;
  if (platformFilter !== 'all' && r.platform.toLowerCase() !== platformFilter) return false;
  const h = r.handle_or_page.toLowerCase().replace(/^@/, '');
  if (handlesFilter) return handlesFilter.has(h);
  if (r.followup_stage === 'done' || r.replied === 'yes') return false;
  const stage = r.followup_stage || '0';
  if (stage !== '0' && stage !== '1') return false;
  const nextDate = r.next_followup_date || '';
  return Boolean(nextDate) && nextDate <= targetDate;
}).slice(0, maxLeads);

const readyForFollowup = [];
const doneUserReplied = [];
const needsHumanReview = [];
const skipped = [];
let blockedReason = null;

if (dueLeads.length > 0) {
  const context = await launchBrowser();
  try {
    const page = context.pages()[0] || (await context.newPage());
    for (let i = 0; i < dueLeads.length; i++) {
      const lead = dueLeads[i];
      const res = lead.platform === 'facebook'
        ? await inspectFbThread(page, lead)
        : await inspectIgThread(page, lead);

      if (res.block) {
        blockedReason = { handle: lead.handle_or_page, platform: lead.platform, reason: res.block };
        break;
      }

      const nextStage = (lead.followup_stage || '0') === '0' ? 1 : 2;
      const item = {
        platform: lead.platform,
        handle: lead.handle_or_page,
        displayName: res.resolvedDisplayName || lead.display_name || lead.handle_or_page,
        profileUrl: lead.profile_url,
        niche: lead.niche,
        region: lead.region,
        location: lead.location,
        hookUsed: lead.hook_used,
        lastMessageSent: lead.message_sent,
        currentStage: Number(lead.followup_stage || 0),
        nextFollowupNumber: nextStage,
        bucket: res.bucket,
        reason: res.reason,
        afterText: res.afterText || '',
      };

      if (res.bucket === 'ready_silent' || res.bucket === 'ready_auto_reply') {
        readyForFollowup.push(item);
        if (!dryRun && res.bucket === 'ready_auto_reply') {
          updateLeadFollowupState(lead.platform, lead.handle_or_page, {
            replied: 'auto_reply',
            ...(res.resolvedDisplayName && !lead.display_name ? { display_name: res.resolvedDisplayName } : {}),
          });
        }
      } else if (res.bucket === 'done_user_replied') {
        doneUserReplied.push(item);
        if (!dryRun) {
          updateLeadFollowupState(lead.platform, lead.handle_or_page, {
            replied: 'yes',
            followup_stage: 'done',
            next_followup_date: '',
          });
        }
      } else if (res.bucket === 'needs_human_review') {
        needsHumanReview.push(item);
      } else {
        skipped.push(item);
      }

      if (i < dueLeads.length - 1) {
        await sleep(randBetween(1000, 1800));
      }
    }
  } finally {
    await context.close();
  }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
const output = {
  targetDate,
  dryRun,
  dueCount: dueLeads.length,
  blockedReason,
  readyCount: readyForFollowup.length,
  doneUserRepliedCount: doneUserReplied.length,
  needsHumanReviewCount: needsHumanReview.length,
  readyForFollowup,
  needsHumanReview,
  doneUserReplied,
  skipped,
};
fs.writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');
console.log(JSON.stringify(output, null, 2));

if (blockedReason) process.exitCode = 2;
