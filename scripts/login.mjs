import { launchBrowser, detectBlockOrLogin, sleep, parseArgs } from './lib.mjs';

const args = parseArgs(process.argv);
const waitSeconds = Number(args.wait || 0);
const platform = (args.platform || 'both').toLowerCase();

const context = await launchBrowser({ headless: false });
try {
  const status = {};

  if (platform === 'both' || platform === 'instagram') {
    const ig = context.pages()[0] || (await context.newPage());
    await ig.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    const block = await detectBlockOrLogin(ig, 'instagram');
    const hasNav = await ig.evaluate(() => Boolean(document.querySelector('a[href="/direct/inbox/"], svg[aria-label="Home"], svg[aria-label="Página inicial"], svg[aria-label="Search"], svg[aria-label="Pesquisa"]')));
    status.instagram = hasNav && !block ? 'logged_in' : (block || 'login_required');
  }

  if (platform === 'both' || platform === 'facebook') {
    const fb = await context.newPage();
    await fb.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    const block = await detectBlockOrLogin(fb, 'facebook');
    const hasNav = await fb.evaluate(() => Boolean(document.querySelector('a[aria-label="Home"], a[aria-label="Página inicial"], div[aria-label="Messenger"], input[placeholder*="Search"], input[placeholder*="Pesquisar"]')));
    status.facebook = hasNav && !block ? 'logged_in' : (block || 'login_required');
  }

  console.log(JSON.stringify({ status }, null, 2));

  if (waitSeconds > 0 && Object.values(status).some((s) => s !== 'logged_in')) {
    console.log(`Waiting up to ${waitSeconds}s for manual login in the open Chrome window...`);
    const deadline = Date.now() + waitSeconds * 1000;
    while (Date.now() < deadline) {
      await sleep(3000);
      let allReady = true;
      for (const p of context.pages()) {
        const u = p.url();
        if (u.includes('instagram.com')) {
          const ok = await p.evaluate(() => Boolean(document.querySelector('a[href="/direct/inbox/"], svg[aria-label="Home"], svg[aria-label="Página inicial"]'))).catch(() => false);
          if (!ok) allReady = false;
        } else if (u.includes('facebook.com')) {
          const ok = await p.evaluate(() => Boolean(document.querySelector('a[aria-label="Home"], a[aria-label="Página inicial"], div[aria-label="Messenger"]'))).catch(() => false);
          if (!ok) allReady = false;
        }
      }
      if (allReady) {
        console.log('ALL_LOGGED_IN');
        break;
      }
    }
  }
} finally {
  await context.close();
}
