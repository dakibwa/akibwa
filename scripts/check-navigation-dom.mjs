/* Rendered regression check for Akibwa's music shelf.
 *
 * Usage: npm run build && npm run check:navigation:dom
 * Optional: CHECK_NAV_URL=https://akibwa.com npm run check:navigation:dom
 */

import { execSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { unpackRanking } from "../components/paper/music-ranking.mjs";
import { mergeShelf } from "../components/paper/music-shelf.mjs";

const outDir = fileURLToPath(new URL("../out", import.meta.url));
const shelfOnly = process.argv.includes("--shelf");
const externalOrigin = shelfOnly ? null : process.env.CHECK_NAV_URL || null;
const failures = [];
let currentSection = "setup";
let cdp;
let origin;

const section = (name) => {
  currentSection = name;
  process.stdout.write(`\n■ ${name}\n`);
};

const check = (ok, message) => {
  process.stdout.write(`  ${ok ? "ok" : "FAIL"} ${message}\n`);
  if (!ok) failures.push(`${currentSection}: ${message}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mime = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".woff2": "font/woff2"
};

const startServer = () =>
  new Promise((resolve) => {
    const server = createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url, "http://local").pathname);
      const candidates = [
        join(outDir, pathname),
        join(outDir, pathname, "index.html"),
        join(outDir, `${pathname.replace(/\/$/, "")}.html`)
      ];
      for (const file of candidates) {
        if (!existsSync(file) || file.endsWith("/") || file.endsWith("out")) continue;
        try {
          const body = readFileSync(file);
          response.writeHead(200, { "content-type": mime[extname(file)] ?? "application/octet-stream" });
          response.end(body);
          return;
        } catch {
          /* Directory candidate; try the next form. */
        }
      }
      response.writeHead(404);
      response.end("not found");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const findChrome = () => {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const path of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ]) {
    if (existsSync(path)) return path;
  }
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      return execSync(`command -v ${name}`, { encoding: "utf8" }).trim();
    } catch {
      /* Keep looking. */
    }
  }
  return null;
};

const launchChrome = (chromeBin, profileDir) =>
  new Promise((resolve, reject) => {
    const processHandle = spawn(
      chromeBin,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--hide-scrollbars",
        "--window-size=1440,900",
        // Newer Linux runners refuse Chrome's own sandbox (18 November 2026).
        ...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
        "about:blank"
      ],
      { stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    let settled = false;
    // A first start on a fresh runner can be slow; say what Chrome said.
    const timer = setTimeout(() => {
      if (!settled) reject(new Error(`Chrome DevTools endpoint did not appear within 45s:\n${stderr.slice(-2000)}`));
    }, 45000);
    const onData = (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      processHandle.stderr.off("data", onData);
      resolve({ processHandle, port: Number(match[1]) });
    };
    processHandle.stderr.on("data", onData);
    processHandle.on("exit", () => {
      clearTimeout(timer);
      if (!settled) reject(new Error(`Chrome exited before DevTools was ready:\n${stderr}`));
    });
  });

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    this.events = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
        return;
      }
      if (!message.method) return;
      this.events.push(message);
      this.waiters = this.waiters.filter((waiter) => {
        if (waiter.method !== message.method) return true;
        waiter.resolve(message.params);
        return false;
      });
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error(`WebSocket failed: ${url}`)), { once: true });
    });
    return new Cdp(socket);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  waitFor(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), timeoutMs);
      this.waiters.push({
        method,
        resolve: (params) => {
          clearTimeout(timer);
          resolve(params);
        }
      });
    });
  }
}

const evaluate = async (expression) => {
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (exceptionDetails) {
    throw new Error(
      `page evaluation failed: ${exceptionDetails.text} ${exceptionDetails.exception?.description ?? ""}`
    );
  }
  return result.value;
};

const goto = async (path = "/") => {
  const loaded = cdp.waitFor("Page.loadEventFired");
  const url = `${origin}${path}`;
  const navigation = await cdp.send("Page.navigate", { url });
  if (!navigation.loaderId) {
    // A hash-only change stays within the document. Let it commit before
    // reloading, or the reload lands on the previous entry and strands a
    // forward entry that later breaks history.back().
    for (let attempt = 0; attempt < 50; attempt++) {
      const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
      if (entries[currentIndex]?.url === url) break;
      await sleep(20);
    }
    await cdp.send("Page.reload");
  }
  await loaded;
  await sleep(300);
};

const setDesktop = async (width = 1440, height = 900) => {
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  });
};

const setMobile = async () => {
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true
  });
};

const pageState = () =>
  evaluate(`(() => {
    const forbiddenIdentity = String.fromCharCode(68, 97, 110, 105, 101, 108, 32, 65, 116, 107, 105, 110, 115, 111, 110);
    const links = [...document.querySelectorAll("a[href]")].map((link) => link.href).filter((href) => href !== location.origin + "/");
    return {
      heading: document.querySelector("h1")?.textContent ?? "",
      tiles: document.querySelectorAll(".music-page .music-tile").length,
      retired: [...document.querySelectorAll("#trek, #career, #websites, .front, .things, .mascot, .night-switch, .bar-rooms, .contact")].length,
      hasPersonalIdentity: document.body.innerText.includes(forbiddenIdentity),
      links: links.length,
      directEmailLinks: links.filter((href) => href.startsWith("mailto:")),
      googlebot: document.querySelector('meta[name="googlebot"]')?.content ?? "",
      overflow: document.documentElement.scrollWidth - innerWidth
    };
  })()`);

const waitFor = async (expression, timeout = 6000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(expression)) return true;
    await sleep(100);
  }
  return false;
};

const checkPublicLanding = async () => {
  // One record for every top album and every other sleeve or song (mergeShelf).
  const published = unpackRanking(JSON.parse(readFileSync(new URL("../public/music-ranking.json", import.meta.url), "utf8")));
  // Albums and singles share the one shelf (Dan, 25 November 2026).
  const shelf = mergeShelf(published.albums, published.songs, published.sleeves, published.singles);
  const RECORDS = shelf.length;
  const SINGLES = shelf.filter((record) => record.kind === "single").length;
  if (shelfOnly) {
    section("the exported homepage");
    await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
    await goto("/");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: ".music-page .music-tile button" });
    check(nodeIds.length === RECORDS && RECORDS > 0, `the homepage ships the music shelf before JavaScript [${nodeIds.length} of ${RECORDS}]`);
    await cdp.send("Emulation.setScriptExecutionDisabled", { value: false });
    await goto("/");
    const personPitch = `document.querySelector('.music-face[aria-label^="Person Pitch, Panda Bear."]')`;
    const relatedFeels = `document.querySelector('.is-related .music-face[aria-label^="Feels, Animal Collective."]')`;
    const shade = (face) => `Number(getComputedStyle(${face}, "::before").opacity)`;
    const otherFace = 'document.querySelector(".music-tile:not(.is-related) .music-face")';
    const onlyOthersDim = `Boolean(${relatedFeels}) && ${shade(personPitch)} === 0 && ${shade(relatedFeels)} === 0 && ${shade(otherFace)} > 0.2`;
    check(await waitFor(`(() => {
      ${personPitch}?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      return ${onlyOthersDim};
    })()`), "hovering Panda Bear dims other sleeves and keeps Animal Collective bright");
    await evaluate(`${personPitch}?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }))`);
    check(await waitFor(`!document.querySelector(".music-tile.is-related") && ${shade(otherFace)} === 0`), "leaving restores the shelf to full brightness");
    check(await waitFor(`(() => {
      if (document.querySelector("#record-tracks")) return true;
      ${personPitch}?.click();
      return false;
    })()`), "choosing a record opens its sheet");
    check(await waitFor(onlyOthersDim), "opening a record without hovering dims unrelated sleeves");
    const other = await evaluate(`(() => {
      const box = document.querySelector(".music-face").getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, ...other, button: "left", clickCount: 1 });
    }
    check(await waitFor(`document.querySelector("#record-tracks h2")?.textContent === "Music for Psychedelic Therapy"`), "one click on the shelf switches the open track sheet");
    check(await evaluate(`(() => {
      const list = document.querySelector("#record-tracks .music-track-list");
      if (!list?.lastElementChild) return false;
      const counts = [...list.children].map(column => column.children.length);
      const right = list.lastElementChild.getBoundingClientRect().right;
      return counts.length > 1 && Math.abs(right - list.getBoundingClientRect().right) <= 1
        && Math.max(...counts) - Math.min(...counts) <= 1;
    })()`), "the album's songs fill the sheet width in balanced columns");
    await setDesktop(390, 844);
    check(await waitFor(`document.querySelectorAll("#record-tracks .music-track-list ol").length === 1
      && document.querySelectorAll("#record-tracks .music-track-list li").length === ${shelf[0].tracks.length}`),
      "narrowing the open album reflows all its songs into one column");
    // Dan, 26 November 2026: a genre's sub-genres are the words on its
    // heading and nowhere else, and each cuts the genre to its records.
    await setDesktop();
    await evaluate(`document.querySelector('.music-order button[data-order="kind"]').click()`);
    const genre = `document.querySelector(".music-group")`;
    check(await waitFor(`(() => {
      const word = ${genre}?.querySelector(".music-index button[aria-pressed]");
      if (!word || document.querySelectorAll(".music-tile").length !== ${RECORDS} || document.querySelector(".music-group h3")) return false;
      word.click();
      return true;
    })()`) && await waitFor(`(() => {
      const count = ${genre}.querySelectorAll(".music-tile").length;
      return Boolean(${genre}.querySelector('.music-index button[aria-pressed="true"]')) && count > 0 && count < ${RECORDS}
        && document.querySelectorAll(".music-tile").length < ${RECORDS}
        && ${genre}.querySelector(".music-group-full").textContent.startsWith(count + " record");
    })()`), "pressing a sub-genre on a genre's heading cuts the genre to its records");
    await evaluate(`${genre}.querySelector('.music-index button[aria-pressed="true"]').click()`);
    check(await waitFor(`!document.querySelector('.music-index button[aria-pressed="true"]') && document.querySelectorAll(".music-tile").length === ${RECORDS}`),
      "pressing it again brings the whole genre back");
    return;
  }
  // Dan, 16 November 2026: akibwa.com is one page, the music shelf.
  section("the page and public boundary");
  await setDesktop();
  await goto("/");
  await sleep(800);
  let state = await pageState();
  const ax = await cdp.send("Accessibility.getFullAXTree");
  const accessibleAlbums = ax.nodes.filter(node => node.role?.value === "button" && node.name?.value?.includes(" listened,"));
  check(accessibleAlbums.length === RECORDS, `every album is available to a screen reader before scrolling [${accessibleAlbums.length} of ${RECORDS}]`);
  const mainHeading = ax.nodes.find((node) => node.role?.value === "heading" && node.properties?.some((property) => property.name === "level" && property.value.value === 1));
  check(mainHeading?.name?.value === "Dan’s Listening History", `the h1 names the page for readers [${mainHeading?.name?.value}]`);
  check(state.tiles === RECORDS, `the page is the shelf of every record [${state.tiles} of ${RECORDS}]`);
  check(state.retired === 0, "the front page, its rooms and its bar are gone");
  check(state.links === 0 && state.directEmailLinks.length === 0, `the shelf links nowhere but home until a sheet opens [${state.links}]`);
  check(!state.hasPersonalIdentity, "the page does not contain the personal full name");
  check(state.googlebot.includes("noimageindex") && state.googlebot.includes("max-snippet:120"), `Google receives the restricted preview policy [${state.googlebot}]`);
  check(await evaluate(`getComputedStyle(document.body).userSelect === "none"`), "the page's text is not selectable");
  for (const width of [320, 390, 560, 800, 1024, 1440, 1920]) {
    await setDesktop(width, width < 700 ? 844 : 900);
    await sleep(900);
    state = await pageState();
    check(state.overflow <= 1, `the page stays inside ${width}px [${state.overflow}px]`);
  }
  await setDesktop();

  section("old links");
  for (const hash of ["trek", "career", "music", "features", "websites"]) {
    await goto(`/?bookmark=old#${hash}`);
    check(await waitFor(`location.href === location.origin + "/" && document.querySelectorAll(".music-page .music-tile").length === ${RECORDS}`), `an old #${hash} bookmark opens the bare homepage`);
  }
  await evaluate('location.hash = "trek"');
  check(await waitFor('location.href === location.origin + "/"'), "a room hash clears even while the shelf is already open");

  section("music");
  await goto("/");
  await sleep(1400);
  const albums = await evaluate(`(() => {
    const map = document.querySelector(".music-page .music-map");
    const tiles = [...map.querySelectorAll(".music-tile")];
    const box = (tile) => tile.getBoundingClientRect();
    const area = (tile) => box(tile).width * box(tile).height;
    const frame = map.getBoundingClientRect();
    return {
      count: tiles.length,
      first: area(tiles[0]),
      last: area(tiles.at(-1)),
      bounded: tiles.every((tile) => Math.abs(box(tile).width - box(tile).height) < 0.5 && box(tile).width >= 44 && box(tile).width <= frame.width / 2 + 1),
      inside: tiles.every((tile) => box(tile).left >= frame.left - 1 && box(tile).right <= frame.right + 1),
      lead: tiles[0].querySelector(".music-face").getAttribute("aria-label"),
      large: tiles[0].querySelector("img").srcset.includes("-large.webp"),
      words: [...document.querySelectorAll(".music-page p")].filter((p) => !p.closest("#record-tracks")).map((p) => p.textContent).join(""),
      head: Boolean(document.querySelector(".music-page .room-head"))
    };
  })()`);
  check(albums.count === RECORDS, `the shelf holds every record, albums and songs merged [${albums.count}]`);
  check(SINGLES > 0 && await evaluate(`document.querySelectorAll('.music-page .music-tile[data-key^="single-"]').length === ${SINGLES} && !document.querySelector(".music-singles")`), `the singles stand on the shelf among the albums, with no switch [${SINGLES}]`);
  check(albums.first > albums.last * 6, `sleeves are sized by hours listened [${Math.round(albums.first)}px² to ${Math.round(albums.last)}px²]`);
  check(albums.bounded && albums.inside, "the sleeves are square, between the floor and the cap, and on the shelf");
  check(albums.lead?.startsWith("Music for Psychedelic Therapy"), `the map starts with the most listened [${albums.lead}]`);
  // Dan, 25 November 2026: the sleeve under the pointer shows its name and
  // its stats under its own row, and the rows beneath move down for it.
  const pointed = await evaluate(`(() => {
    const faces = [...document.querySelectorAll(".music-page .music-face")];
    const face = faces.find((button) => button.getAttribute("aria-label").startsWith("Graceland"));
    const last = faces.at(-1);
    const before = last.getBoundingClientRect().top;
    face.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    return new Promise((done) => setTimeout(() => {
      const glance = document.querySelector(".music-page #record-glance");
      done({
        says: glance?.querySelector(".music-release")?.textContent ?? "",
        songs: glance?.querySelectorAll(".music-track-list li").length ?? 0,
        pushes: Boolean(glance) && getComputedStyle(glance).position !== "absolute" && Math.abs(last.getBoundingClientRect().top - before - glance.offsetHeight - 4) <= 1,
        under: Boolean(glance) && Math.abs(glance.getBoundingClientRect().top - face.getBoundingClientRect().bottom - 4) <= 1
      });
      face.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    }, 500));
  })()`);
  check(/^GracelandPaul Simon1986[\d,]+ plays\d[\d,.]* hours$/.test(pointed.says) && pointed.songs > 5, `pointing at a sleeve shows its name, artist, year, plays, hours and songs [${pointed.says}, ${pointed.songs} songs]`);
  check(pointed.pushes && pointed.under, `the sheet opens under its sleeve's row and the rows beneath make room [${JSON.stringify(pointed)}]`);
  check(await waitFor(`!document.querySelector(".music-page #record-glance")`, 2000), "leaving the sleeve puts its sheet away");
  await evaluate(`[...document.querySelectorAll(".music-page .music-face")].find((button) => button.getAttribute("aria-label").startsWith("Graceland")).dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: 200, clientY: 200 }))`);
  check(await waitFor(`Boolean(document.querySelector(".music-page #record-glance"))`, 2000), "hovering reopens the glance sheet");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  check(await waitFor(`!document.querySelector(".music-page #record-glance")`, 2000), "Escape dismisses an unpinned hover sheet");
  for (const [order, heading] of [["kind", "ambient"], ["released", "2020s"]]) {
    await evaluate(`document.querySelector('.music-page .music-order button[data-order="${order}"]').click()`);
    check(await waitFor(`(() => { const heads = [...document.querySelectorAll(".music-page .music-group-head")].map((head) => head.firstElementChild.textContent); return heads.includes(${JSON.stringify(heading)}) && document.querySelectorAll(".music-page .music-tile").length === ${RECORDS}; })()`, 4000), `the ${order} order sorts every record under its headings`);
  }
  // Dan, 18 November 2026: a year holds every record played in it, once each.
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="year"]').click()`);
  check(await waitFor(`(() => {
    const groups = [...document.querySelectorAll(".music-page .music-group")];
    if (!groups.some((group) => group.querySelector(".music-group-head span")?.textContent === "2026")) return false;
    return groups.every((group) => {
      const keys = [...group.querySelectorAll(".music-tile")].map((tile) => tile.dataset.key);
      return keys.length && new Set(keys).size === keys.length;
    }) && document.querySelectorAll(".music-page .music-tile").length > ${RECORDS};
  })()`, 4000), "the year order holds every record played in each year");
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="hours"]').click()`);
  // Dan, 26 November 2026: the hours order is headed with what the whole
  // shelf holds, as a genre is with what it holds.
  check(await waitFor(`(() => {
    const heads = [...document.querySelectorAll(".music-page .music-group-head")];
    return heads.length === 1 && heads[0].firstElementChild.textContent === "All time"
      && heads[0].querySelector(".music-group-full").textContent.startsWith("${RECORDS.toLocaleString("en-GB")} records · ")
      && document.querySelector(".music-page .music-face")?.getAttribute("aria-label").startsWith("Music for Psychedelic Therapy");
  })()`, 4000), "the hours order puts the shelf back, most listened first, under what the whole shelf holds");
  // Backing out to the current order before a pending turn applies must not leave the shelf veiled.
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="kind"]').click()`);
  await sleep(50);
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="hours"]').click()`);
  await sleep(400);
  check(await evaluate(`(() => {
    const map = document.querySelector(".music-page .music-map");
    return !map.hasAttribute("data-veiled") && map.classList.contains("is-by-hours");
  })()`), "returning to the current order before a pending turn unveils the shelf at once");
  // Leaving an order while a sub-genre cut is still pending must not drop the veil early or glide sleeves.
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="kind"]').click()`);
  await waitFor(`document.querySelector(".music-page .music-map")?.classList.contains("is-by-kind") && !document.querySelector(".music-page .music-map")?.hasAttribute("data-veiled")`, 4000);
  const cutToSort = await evaluate(`(async () => {
    let earlyUnveil = false;
    let glided = false;
    document.querySelector(".music-page .music-group .music-index button")?.click();
    await new Promise((done) => setTimeout(done, 40));
    document.querySelector('.music-page .music-order button[data-order="hours"]').click();
    for (let step = 0; step < 20; step += 1) {
      await new Promise((done) => setTimeout(done, 20));
      const map = document.querySelector(".music-page .music-map");
      if (!map.hasAttribute("data-veiled") && map.classList.contains("is-by-kind")) earlyUnveil = true;
      if (document.getAnimations().some((animation) => animation.effect?.target?.classList?.contains("music-tile"))) glided = true;
    }
    const map = document.querySelector(".music-page .music-map");
    return { earlyUnveil, glided, hours: map.classList.contains("is-by-hours"), veiled: map.hasAttribute("data-veiled") };
  })()`);
  check(!cutToSort.earlyUnveil && !cutToSort.glided && cutToSort.hours && !cutToSort.veiled, `switching orders mid-cut turns the page cleanly without gliding [${JSON.stringify(cutToSort)}]`);
  // Jumping to another year while hovering a sleeve must dismiss its glance sheet and undim the shelf.
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="year"]').click()`);
  await waitFor(`document.querySelector(".music-page .music-map")?.classList.contains("is-by-year") && !document.querySelector(".music-page .music-map")?.hasAttribute("data-veiled")`, 4000);
  const hoverJump = await evaluate(`(async () => {
    const face = document.querySelector(".music-page #shelf-group-0 .music-face");
    const box = face.getBoundingClientRect();
    face.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: box.left + 10, clientY: box.top + 10 }));
    await new Promise((done) => setTimeout(done, 250));
    const opened = Boolean(document.querySelector(".music-page #record-glance"));
    const jump = [...document.querySelectorAll(".music-page #shelf-group-0 .music-index button")].at(-1);
    face.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: jump }));
    jump?.click();
    await new Promise((done) => setTimeout(done, 700));
    return {
      opened,
      glance: Boolean(document.querySelector(".music-page #record-glance")),
      inspecting: document.querySelectorAll(".music-page .music-row[data-inspecting]").length,
      scrolled: window.scrollY > 500
    };
  })()`);
  check(hoverJump.opened && !hoverJump.glance && hoverJump.inspecting === 0 && hoverJump.scrolled, `jumping to another year clears any open glance sheet and restores full brightness [${JSON.stringify(hoverJump)}]`);
  await evaluate(`window.scrollTo({ top: 0, behavior: "instant" })`);
  // Switching orders while a far year jump is pending must cancel the jump rather than scroll mid-veil.
  const jumpToSort = await evaluate(`(async () => {
    let scrolled = false;
    [...document.querySelectorAll(".music-page #shelf-group-0 .music-index button")].at(-1)?.click();
    await new Promise((done) => setTimeout(done, 40));
    document.querySelector('.music-page .music-order button[data-order="hours"]').click();
    for (let step = 0; step < 20; step += 1) {
      await new Promise((done) => setTimeout(done, 20));
      if (window.scrollY > 0) scrolled = true;
    }
    const map = document.querySelector(".music-page .music-map");
    return { scrolled, hours: map.classList.contains("is-by-hours"), veiled: map.hasAttribute("data-veiled") };
  })()`);
  check(!jumpToSort.scrolled && jumpToSort.hours && !jumpToSort.veiled, `switching orders mid-jump cancels the pending year jump [${JSON.stringify(jumpToSort)}]`);
  check(albums.large, "sleeves drawn large offer the high-resolution rung");
  check(albums.words === "" && !albums.head, `the shelf explains nothing it need not [${albums.words}]`);
  // Pressing / on desktop focuses the open search field without revealing an empty clear button.
  await evaluate(`document.activeElement?.blur()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "/", code: "Slash", text: "/" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "/", code: "Slash" });
  check(await evaluate(`document.activeElement?.id === "record-query" && !document.querySelector(".music-search-clear")`), "pressing / on desktop focuses search without an empty clear button");
  // The search knows who plays with whom, and eras.
  await cdp.send("Input.insertText", { text: "panda bear" });
  check(await waitFor(`(() => { const faces = [...document.querySelectorAll(".music-page .music-face")].map((face) => face.getAttribute("aria-label")); return faces.length > 1 && faces.length < 60 && faces.some((label) => label.includes("Animal Collective")); })()`, 8000), "searching Panda Bear also finds Animal Collective");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(600);
  check(await evaluate(`document.querySelectorAll(".music-page .music-tile").length === ${RECORDS}`), "Escape clears the search");
  const smallest = await evaluate(`Math.min(...[...document.querySelectorAll(".music-page .music-tile")].map((tile) => tile.offsetWidth))`);
  check(smallest >= 44, `the smallest square is big enough to see [${smallest}px]`);
  const graceland = `[...document.querySelectorAll(".music-page .music-face")].find((button) => button.getAttribute("aria-label").startsWith("Graceland"))`;
  await evaluate(`${graceland}.click()`);
  check(await waitFor(`Boolean(document.querySelector(".music-page #record-tracks .music-track-list li"))`, 8000), "an album opens its track list once the file loads");
  check(await evaluate(`document.querySelector("#music-tracks-title")?.textContent === "Graceland" && [...document.querySelectorAll(".music-track-list li")].length > 5`), "the track list shows the album's songs with plays and hours");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(500);
  check(await evaluate(`!document.querySelector("#record-tracks")`), "Escape closes the track list");
  check(await evaluate(`document.activeElement?.classList.contains("music-face") && document.activeElement?.getAttribute("aria-label").startsWith("Graceland")`), "closing a sheet returns keyboard focus to its album");
  // Long titles on a single-line desktop header must leave the artist line its minimum room.
  await setDesktop(960, 900);
  await sleep(300);
  const longHeader = await evaluate(`(async () => {
    const longest = [...document.querySelectorAll(".music-page .music-face")]
      .sort((a, b) => (b.getAttribute("aria-label")?.split(",")[0].length ?? 0) - (a.getAttribute("aria-label")?.split(",")[0].length ?? 0))[0];
    longest?.click();
    await new Promise((done) => setTimeout(done, 200));
    const by = document.querySelector("#record-tracks .music-release-by");
    const sheet = document.querySelector("#record-tracks");
    return {
      width: by ? Math.round(by.getBoundingClientRect().width) : 0,
      overflow: sheet ? sheet.scrollWidth - sheet.clientWidth : 99
    };
  })()`);
  check(longHeader.width >= 40 && longHeader.overflow <= 1, `a long title keeps the artist visible on a 960px header [${JSON.stringify(longHeader)}]`);
  await setDesktop();
  check(await evaluate(`!document.body.innerHTML.includes("spotify:")`), "no track identifiers reach the page");
  await evaluate(`${graceland}.click()`);
  await waitFor(`Boolean(document.querySelector("#record-tracks"))`);
  await goto("/");
  check(await evaluate(`!document.querySelector("#record-tracks")`), "loading the page again does not reopen the previous sheet");
  for (const width of [320, 360, 401, 414, 479, 480, 600, 720, 820]) {
    await setDesktop(width, 844);
    await sleep(500);
    const fit = await evaluate(`(() => { const map = document.querySelector(".music-page .music-map").getBoundingClientRect(); const wide = [...document.querySelectorAll("body *")].filter((element) => element.getBoundingClientRect().right > innerWidth + 1).map((element) => element.tagName + "." + String(element.className).split(" ")[0]).slice(0, 3); return { ok: document.documentElement.scrollWidth <= innerWidth + 1 && map.right <= innerWidth, wide, right: Math.round(map.right) }; })()`);
    check(fit.ok, `the music map fits ${width}px [${fit.right}px ${fit.wide.join(", ")}]`);
    // Dan, 18 November 2026: the bar is one even row at every width.
    const row = await evaluate(`(() => {
      const items = [document.querySelector(".music-page .music-sign"), ...document.querySelectorAll(".music-order button, .music-find")].filter(element => element.offsetWidth).map((element) => element.getBoundingClientRect());
      // One line: every item shares a centre, the words stay one line tall.
      return { centres: new Set(items.map((box) => Math.round(box.top + box.height / 2))).size, tall: Math.max(...items.slice(1).map((box) => box.height)), overlap: items.some((box, at) => at && box.left < items[at - 1].right - 0.5) };
    })()`);
    check(row.centres === 1 && row.tall <= 44 && !row.overlap, `the bar keeps one row at ${width}px [${JSON.stringify(row)}]`);
  }
  await setDesktop();

  section("phone search and track sheets");
  await setMobile();
  await goto("/");
  await evaluate(`document.querySelector(".music-find").click()`);
  check(await waitFor(`document.activeElement.matches(".music-search input")`), "opening search focuses the phone field");
  await cdp.send("Input.insertText", { text: "radiohead" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  check(await waitFor(`document.activeElement.matches(".music-find") && document.querySelector(".music-find").getAttribute("aria-expanded") === "false"`), "dismissing phone search returns focus to its visible button");

  section("album details from the exported catalogue");
  await cdp.send("Network.enable");
  await cdp.send("Network.setBlockedURLs", { urls: ["*music-ranking.json*", "*music-meta.json*", "*music-years.json*", "*music-kinds.json*", "*music-links.json*"] });
  await goto("/");
  await evaluate('document.querySelector(".music-face").click()');
  check(await waitFor('Boolean(document.querySelector("#record-tracks .music-track-list li"))'), "album tracks open without a second data request");
  check(await evaluate('document.querySelectorAll("#record-tracks a").length === 0'), "streaming services are absent from the album sheet");
  check(await evaluate(`(() => {
    const sheet = document.querySelector("#record-tracks");
    return sheet.scrollWidth <= sheet.clientWidth + 1;
  })()`), "an open phone sheet fits its actual width when its tracks open");
  check(await evaluate(`(() => {
    const strip = document.querySelector("#record-tracks");
    const list = strip.querySelector(".music-track-list");
    const tracks = [...strip.querySelectorAll("li")];
    const box = strip.getBoundingClientRect();
    return strip.previousElementSibling.contains(document.querySelector('.music-face[aria-expanded="true"]'))
      && tracks.length === ${shelf[0].tracks.length}
      && tracks.every(track => track.getBoundingClientRect().right <= box.right + 1 && track.querySelector(".music-track-hours")?.textContent)
      && tracks.at(-1).offsetTop > tracks[0].offsetTop && list.scrollWidth <= list.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`), "the phone lists every track and its time in a wrapping list under the selected row");
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(`!document.querySelector("#record-tracks")`, 2000);
  await evaluate(`(() => {
    const single = document.querySelector('.music-tile[data-key^="single-"] .music-face');
    single.scrollIntoView({ block: "end", behavior: "instant" });
    single.click();
  })()`);
  check(await waitFor(`(() => {
    const strip = document.querySelector("#record-tracks");
    const face = document.querySelector('.music-tile[data-key^="single-"] .music-face[aria-expanded="true"]');
    if (!strip || !face) return false;
    const box = strip.getBoundingClientRect();
    return strip.hasAttribute("data-above") && strip.nextElementSibling?.contains(face) && box.top >= 0 && box.bottom <= innerHeight + 1;
  })()`, 4000), "tapping a sleeve at the bottom of a phone screen opens its sheet above the row in view");

  await cdp.send("Network.setBlockedURLs", { urls: [] });

  section("without JavaScript");
  await setDesktop(320, 568);
  await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
  await goto("/");
  await cdp.send("Emulation.setScriptExecutionDisabled", { value: false });
  check(await evaluate(`document.querySelectorAll(".music-page .music-tile").length === ${RECORDS}`), "the shelf is there without JavaScript");
  check(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), "the shelf fits a 320px phone without JavaScript");
  await setDesktop();

  section("reduced motion");
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await goto("/");
  await sleep(800);
  await evaluate(`window.scrollTo({ top: 1600, behavior: "instant" })`);
  await evaluate(`document.querySelector('.music-page .music-order button[data-order="kind"]').click()`);
  await sleep(300);
  check(await evaluate(`window.scrollY === 0 && document.querySelectorAll(".music-page .music-group-head").length > 0 && !document.getAnimations().some((animation) => animation.playState === "running" && animation.effect?.target?.classList?.contains("music-tile"))`), "under reduced motion an order sorts the shelf without gliding and returns to the top");

  section("forced colors");
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "forced-colors", value: "active" }] });
  await evaluate(`document.querySelector(".music-page .music-group .music-index button")?.click()`);
  await sleep(150);
  const forced = await evaluate(`(() => {
    const input = document.querySelector("#record-query");
    input?.focus();
    const search = getComputedStyle(document.querySelector(".music-search"));
    const cut = document.querySelector('.music-group .music-index button[aria-pressed="true"]');
    const mark = document.querySelector(".music-group .music-index-mark");
    return {
      searchBorder: parseFloat(search.borderTopWidth) > 0,
      searchOutline: search.outlineStyle !== "none" && parseFloat(search.outlineWidth) > 0,
      cutUnderline: cut ? getComputedStyle(cut).textDecorationLine.includes("underline") : false,
      markKept: mark ? getComputedStyle(mark).forcedColorAdjust === "none" : false
    };
  })()`);
  check(forced.searchBorder && forced.searchOutline && forced.cutUnderline && forced.markKept, `forced-colors keeps search boundaries, focus and active sub-genre visible [${JSON.stringify(forced)}]`);
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });

  section("console");
  const errors = cdp.events.filter((event) => event.method === "Runtime.exceptionThrown" || (event.method === "Runtime.consoleAPICalled" && event.params.type === "error"));
  check(errors.length === 0, `no page errors [${errors.map((event) => event.params.exceptionDetails?.text ?? event.params.args?.[0]?.value).join(" | ")}]`);
};

const main = async () => {
  if (!externalOrigin && !existsSync(join(outDir, "index.html"))) {
    console.error("out/index.html not found — run `npm run build` first.");
    process.exit(2);
  }
  const chromeBin = findChrome();
  if (!chromeBin) {
    console.error("No Chrome/Chromium found. Set CHROME_BIN to a browser binary.");
    process.exit(2);
  }

  const timeoutMs = 180000;
  const watchdog = setTimeout(() => {
    console.error(`\nNavigation DOM check timed out after ${timeoutMs / 1000}s.`);
    process.exit(1);
  }, timeoutMs);
  watchdog.unref();

  let server = null;
  if (externalOrigin) {
    origin = externalOrigin.replace(/\/$/, "");
  } else {
    server = await startServer();
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  process.stdout.write(`Checking Akibwa public boundary against ${origin}\n`);

  const profileDir = mkdtempSync(join(tmpdir(), "akibwa-public-check-"));
  const { processHandle, port } = await launchChrome(chromeBin, profileDir);

  try {
    let pageTarget = null;
    for (let attempt = 0; attempt < 20 && !pageTarget; attempt += 1) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      pageTarget = targets.find((target) => target.type === "page") ?? null;
      if (!pageTarget) await sleep(150);
    }
    if (!pageTarget) throw new Error("no page target exposed by Chrome");
    cdp = await Cdp.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    // Native focus events are suppressed while the headless page is inactive.
    await cdp.send("Page.bringToFront");
    await checkPublicLanding();
  } finally {
    cdp?.socket.close();
    try {
      if (processHandle.exitCode === null && processHandle.signalCode === null) {
        await new Promise((resolve) => {
          const force = setTimeout(() => {
            processHandle.kill('SIGKILL');
            resolve();
          }, 1500);
          processHandle.once('exit', () => { clearTimeout(force); resolve(); });
          processHandle.kill();
        });
      }
    } catch {
      /* Already gone. */
    }
    processHandle.stderr?.destroy();
    processHandle.unref();
    server?.close();
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* Best effort. */
    }
    clearTimeout(watchdog);
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} public-boundary check(s) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log("\nAkibwa public-boundary DOM checks passed.");
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
