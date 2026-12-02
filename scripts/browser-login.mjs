#!/usr/bin/env node
/**
 * Opens a Chromium-based browser (Brave, Chrome, or Edge) for FamilySearch login
 * and saves the session cookie locally. Uses a real installed browser instead of
 * Playwright's bundled Chromium to avoid bot detection.
 *
 * Usage: npm run login
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir, platform } from 'os';
import { join } from 'path';

const configDir = join(homedir(), '.familysearch-mcp');
const configPath = join(configDir, 'config.json');
const braveProfileDir = join(configDir, 'brave-profile');

// Real, installed Chromium-based browsers. Playwright's bundled Chromium is
// blocked by FamilySearch bot detection, so we drive one of these instead.
// Brave is preferred; Chrome and Edge also work.
const BROWSER_PATHS = {
  darwin: [
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/brave-browser',
    '/usr/bin/brave',
    '/snap/bin/brave',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
  win32: [
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'BraveSoftware/Brave-Browser/Application/brave.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'BraveSoftware/Brave-Browser/Application/brave.exe'),
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
    join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  ],
};

function findBrowserExecutable() {
  // BROWSER_PATH takes precedence; BRAVE_PATH stays supported for compatibility.
  const override = process.env.BROWSER_PATH || process.env.BRAVE_PATH;
  if (override && existsSync(override)) {
    return override;
  }

  const candidates = BROWSER_PATHS[platform()] || [];
  return candidates.find((path) => existsSync(path)) || null;
}

const loginTimeoutMinutes = Number(process.env.LOGIN_TIMEOUT_MINUTES) || 5;

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function loadConfig() {
  if (!existsSync(configPath)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(config) {
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2));
}

// FamilySearch issues an fssessionid cookie to anonymous visitors too, so the
// cookie alone doesn't prove sign-in. Call an endpoint that 401s for anonymous
// sessions from inside the page (so bot-protection cookies and TLS match).
// Returns the user's tree person ID ('' if they have none) or null if not signed in.
async function checkSignedIn(page) {
  if (hostnameOf(page.url()) !== 'www.familysearch.org') {
    return null;
  }
  try {
    return await page.evaluate(async () => {
      const response = await fetch('/service/tree/tree-data/user/CURRENT/starting-person-id', {
        headers: { Accept: 'application/json' },
        credentials: 'include',
      });
      if (!response.ok) {
        return null;
      }
      const text = (await response.text()).trim();
      try {
        const data = JSON.parse(text);
        return typeof data === 'string' ? data : data?.personId || data?.id || '';
      } catch {
        return text;
      }
    });
  } catch {
    // The page navigated mid-evaluate (e.g. redirecting through sign-in); try again next poll.
    return null;
  }
}

async function readLoggedInUser(page) {
  try {
    return await page.evaluate(async () => {
      // FamilySearch versions the key (...-v3-user, ...-v4-user), so match any version.
      const userKey = Object.keys(localStorage).find((key) => /-v\d+-user$/.test(key));
      if (userKey) {
        try {
          const user = JSON.parse(localStorage.getItem(userKey) || '{}').user;
          if (user?.cisId) {
            return {
              displayName: user.displayName || user.contactName || 'FamilySearch user',
              personId: user.personId || '',
            };
          }
        } catch {
          // fall through to platform API
        }
      }

      // Newer site versions may not keep displayName/personId in localStorage;
      // ask the platform API from inside the page (same-origin, uses session cookie).
      try {
        const response = await fetch('/platform/users/current', {
          headers: { Accept: 'application/json' },
          credentials: 'include',
        });
        if (response.ok) {
          const user = (await response.json()).users?.[0];
          if (user) {
            return {
              displayName: user.displayName || user.contactName || 'FamilySearch user',
              personId: user.personId || '',
            };
          }
        }
      } catch {
        // fall through
      }

      return null;
    });
  } catch {
    return null;
  }
}

async function main() {
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    console.error('No supported browser (Brave, Chrome, or Edge) found.');
    console.error('Install one, or set BROWSER_PATH to a Chromium-based browser executable.');
    process.exit(1);
  }

  if (!existsSync(braveProfileDir)) {
    mkdirSync(braveProfileDir, { recursive: true });
  }

  console.error(`Opening browser for FamilySearch login (${browserPath})...`);
  console.error(
    `Sign in at familysearch.org. This window waits until you are fully logged in (up to ${loginTimeoutMinutes} minute${loginTimeoutMinutes === 1 ? '' : 's'}).`,
  );

  const context = await chromium.launchPersistentContext(braveProfileDir, {
    executablePath: browserPath,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled'],
  });

  let browserClosed = false;
  context.on('close', () => {
    browserClosed = true;
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.goto('https://www.familysearch.org/en/');

  // Poll every open tab until both an authenticated request succeeds and the
  // fssessionid cookie is present on www.familysearch.org.
  const deadline = Date.now() + loginTimeoutMinutes * 60 * 1000;
  let signedInPage;
  let startingPersonId = null;
  while (Date.now() < deadline && !signedInPage) {
    if (browserClosed || context.pages().length === 0) {
      console.error('Browser closed before login completed.');
      process.exit(1);
    }
    const cookies = await context.cookies(['https://www.familysearch.org']);
    if (cookies.some((cookie) => cookie.name === 'fssessionid' && cookie.value)) {
      for (const candidate of context.pages()) {
        startingPersonId = await checkSignedIn(candidate);
        if (startingPersonId !== null) {
          signedInPage = candidate;
          break;
        }
      }
    }
    if (!signedInPage) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  if (!signedInPage) {
    console.error('Timed out waiting for login.');
    await context.close();
    process.exit(1);
  }

  // Give the page a moment to finish writing its other session cookies.
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const storedUser = await readLoggedInUser(signedInPage);
  const user = {
    displayName: storedUser?.displayName || 'FamilySearch user',
    personId: storedUser?.personId || startingPersonId || '',
  };

  const cookies = await context.cookies(['https://www.familysearch.org']);
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const sessionCookie = cookies.find((cookie) => cookie.name === 'fssessionid');
  const anidCookie = cookies.find((cookie) => cookie.name === 'fs_anid');

  if (!sessionCookie?.value) {
    console.error('Login was not detected. Make sure you signed in with your FamilySearch account.');
    await context.close();
    process.exit(1);
  }

  const existing = loadConfig();

  const config = {
    cookies: cookieHeader,
    sessionId: sessionCookie.value,
    fsAnid: anidCookie?.value || existing.fsAnid || '',
    userDisplayName: user.displayName,
    userPersonId: user.personId,
  };

  saveConfig(config);
  console.error(`Signed in as ${user.displayName}${user.personId ? ` (${user.personId})` : ''}.`);
  console.error(`Session saved to ${configPath}`);

  await context.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
