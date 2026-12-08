// Page publique de réservation : la molette d'heures (CSS scroll-snap) sélectionne bien le créneau centré,
// à la souris, au clavier, au doigt ; repli en liste de boutons. Vrai serveur, aucune réservation créée ici.
import { test, expect, type Page } from "@playwright/test";

const everyDay = Object.fromEntries(["0", "1", "2", "3", "4", "5", "6"].map((d) => [d, [["00:00", "23:30"]]]));
test.beforeAll(async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL }), r = ctx.request;
  expect((await r.post("/api/login", { data: { password: "e2e-mot-de-passe" } })).status()).toBe(200);
  await r.post("/api/modules/rdv", { data: { enabled: true } });
  const made = await r.post("/api/rdv/types", { data: { slug: "molette", name: "[PRO] Échange 15 min", duration_min: 15, location_kind: "meet", location_value: "https://meet.google.com/abc-defg-hij", rules: everyDay, min_notice_h: 0,
    theme: { preset: "nadir", title: "Échange de 15 min avec Nadir", chooser: true } } });
  expect([201, 400]).toContain(made.status());
  await ctx.close();
});

/** Charge la page d'un projet et ouvre un jour entier (le jour courant peut n'avoir presque plus de créneaux). */
async function open(page: Page, projet = "nadir", extra = "") {
  await page.goto(`/rdv/molette?projet=${projet}${extra}`);
  const days = page.locator("#days button.has");
  await expect(days.nth(1)).toBeVisible();
  await days.nth(1).click();
  await expect(page.locator("#slots .opt").nth(5)).toBeAttached();
}
const selected = (page: Page) => page.evaluate(() => [...document.querySelectorAll("#slots .opt")].findIndex((o) => o.getAttribute("aria-selected") === "true"));
const texts = (page: Page) => page.evaluate(() => [...document.querySelectorAll("#slots .opt")].map((o) => o.textContent));
const itemH = (page: Page) => page.evaluate(() => (document.querySelector("#slots .opt") as HTMLElement).offsetHeight);

test("les 5 thèmes affichent la molette : listbox, option centrée mise en avant", async ({ page }) => {
  for (const k of ["locio", "fundroad", "searchtide", "amens", "nadir"]) {
    await open(page, k);
    await expect(page.locator("#slots")).toHaveAttribute("role", "listbox");
    expect(await page.evaluate(() => document.documentElement.dataset.p)).toBe(k);
    expect(await selected(page)).toBe(0);
    const d = await page.evaluate(() => [...document.querySelectorAll("#slots .opt")].slice(0, 3).map((o) => (o as HTMLElement).dataset.d));
    expect(d).toEqual(["0", "1", "2"]);
    await expect.poll(() => page.evaluate(() => { const o = document.querySelectorAll("#slots .opt"); return +getComputedStyle(o[0]).opacity > +getComputedStyle(o[3]).opacity; })).toBe(true);
  }
});

test("le défilement sélectionne le bon créneau, et « Confirmer » valide celui du centre", async ({ page }) => {
  await open(page);
  const all = await texts(page), h = await itemH(page);
  await page.evaluate((top) => document.getElementById("slots")!.scrollTo({ top, behavior: "instant" }), 7 * h);
  await expect.poll(() => selected(page)).toBe(7);
  expect(await page.evaluate(() => document.getElementById("slots")!.getAttribute("aria-activedescendant"))).toBe("o7");
  await page.locator("#slotGo").click();
  await expect(page.locator("#form")).toBeVisible();
  await expect(page.locator("#chosen")).toContainText(all[7]!);
});

test("clavier : flèches, Fin, Entrée ; Tab atteint « Confirmer »", async ({ page }) => {
  await open(page);
  const all = await texts(page);
  await page.locator("#slots").focus();
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown");
  await expect.poll(() => selected(page)).toBe(2);
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => selected(page)).toBe(1);
  await page.keyboard.press("End");
  await expect.poll(() => selected(page)).toBe(all.length - 1);
  await page.keyboard.press("Home"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown");
  await expect.poll(() => selected(page)).toBe(3);
  await page.keyboard.press("Tab");
  await expect(page.locator("#slotGo")).toBeFocused();
  await page.locator("#slots").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#chosen")).toContainText(all[3]!);
});

test("souris : molette et glisser", async ({ page }) => {
  await open(page);
  const h = await itemH(page), box = (await page.locator("#slots").boundingBox())!, cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, 3 * h);
  await expect.poll(() => selected(page)).toBeGreaterThanOrEqual(1);
  const afterWheel = await selected(page);
  await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx, cy - 2 * h, { steps: 8 }); await page.mouse.up();
  await expect.poll(() => selected(page)).toBe(afterWheel + 2);
  const all = await texts(page), i = await selected(page);
  await page.locator("#slotGo").click();
  await expect(page.locator("#chosen")).toContainText(all[i]!);
});

test("repli en liste de boutons (?liste=1) : un clic valide l'heure", async ({ page }) => {
  await open(page, "amens", "&liste=1");
  await expect(page.locator("#slots")).toHaveClass(/plain/);
  await expect(page.locator("#slotGo")).toBeHidden();
  const all = await texts(page);
  await page.locator("#slots .opt").nth(4).click();
  await expect(page.locator("#chosen")).toContainText(all[4]!);
});

test.describe("mobile 375 px", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  test("au doigt : le geste sélectionne le créneau, rien ne déborde", async ({ page }) => {
    await open(page, "locio");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const h = await itemH(page);
    await page.locator("#slots").scrollIntoViewIfNeeded();
    const box = (await page.locator("#slots").boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const x = Math.round(box.x + box.width / 2), y0 = Math.round(box.y + box.height / 2);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
    for (let k = 1; k <= 12; k++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y0 - Math.round((3 * h * k) / 12) }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => selected(page)).toBeGreaterThanOrEqual(2);
    const all = await texts(page), i = await selected(page);
    await page.locator("#slotGo").click();
    await expect(page.locator("#chosen")).toContainText(all[i]!);
  });
});

test("mouvement réduit : pas de transition, la sélection fonctionne", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "fundroad");
  await page.locator("#slots").focus(); await page.keyboard.press("ArrowDown");
  await expect.poll(() => selected(page)).toBe(1);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector("#slots .opt")!).transitionDuration)).toBe("0s");
});
