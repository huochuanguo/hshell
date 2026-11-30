const assert = require("node:assert/strict");
const { chromium } = require(
  process.env.HSHELL_PLAYWRIGHT ?? "playwright-core",
);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.HSHELL_CHROMIUM,
    headless: true,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 1024, height: 700 },
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(
      new URL(
        "/scripts/windows-ui.html",
        process.env.HSHELL_VITE ?? "http://127.0.0.1:1420",
      ).href,
    );
    await page.locator("[data-select-host]").dblclick();
    await page.locator("#session-status").getByText("会话运行中").waitFor();
    await page.locator("#toggle-files").click();
    const pane = page.locator("#files-pane");
    await pane.getByText("上传最多 6 路 · 下载最多 2 路", { exact: true }).waitFor();
    await pane.locator(".file-row").first().waitFor();
    const list = pane.getByRole("listbox");
    const path = pane.getByRole("textbox", { name: "远程 Unix 目录" });
    const base = "/home/测试用户";
    const file = "C:\\Temp\\粘贴.txt";
    const folder = "C:\\Temp\\上传文件夹";
    const log = async () =>
      JSON.parse(await page.locator("#fixture-output").textContent());
    const calls = async (cmd) =>
      (await log()).filter((item) => item.cmd === cmd);
    const setClipboard = (files, delay = 0) =>
      page.evaluate(
        (detail) =>
          window.dispatchEvent(
            new CustomEvent("hshell-fixture-clipboard", { detail }),
          ),
        { files, delay },
      );
    const change = (suffix, status, error = null) =>
      page.evaluate(
        (detail) =>
          window.dispatchEvent(
            new CustomEvent("hshell-fixture-transfer", { detail }),
          ),
        { remote: `${base}/${suffix}`, status, error },
      );
    await setClipboard([file, folder]);
    await path.focus();
    await list.hover();
    await page.keyboard.press("Control+V");
    assert.equal((await calls("sftp_clipboard_paths")).length, 0);
    await pane.locator(".files-heading strong").click();
    await list.hover();
    await page.keyboard.press("Control+V");
    const group = pane.locator("details.transfer-group");
    await group.waitFor();
    await group.getByText("剩余 2 项", { exact: false }).waitFor();
    assert.equal(await group.evaluate((node) => node.open), false);
    assert.equal(await group.locator(".transfer-row").count(), 2);
    assert.equal(
      await group.locator(".transfer-row").first().isVisible(),
      false,
    );
    assert.deepEqual((await calls("sftp_inspect_upload")).at(-1).paths, [
      file,
      folder,
    ]);
    assert.equal((await calls("sftp_inspect_upload")).at(-1).directory, base);
    await group.locator("summary").click();
    await group.getByText("子目录/第二个.txt", { exact: true }).waitFor();
    await change("上传文件夹/文件.txt", "complete");
    await group
      .getByText("文件.txt", { exact: true })
      .waitFor({ state: "detached" });
    await group.getByText("剩余 1 项", { exact: false }).waitFor();
    assert.equal(await group.evaluate((node) => node.open), true);
    assert.equal(await group.locator(".transfer-row").count(), 1);
    await change("上传文件夹/子目录/第二个.txt", "paused", "网络暂不可用");
    await group.getByText("网络暂不可用").waitFor();
    await group.getByText("1 待处理", { exact: false }).waitFor();
    await group.getByRole("button", { name: "继续" }).click();
    await group.getByText("传输中", { exact: true }).waitFor();
    await change("上传文件夹/子目录/第二个.txt", "complete");
    await group.waitFor({ state: "detached" });
    await change("粘贴.txt", "complete");
    await pane.getByText("暂无传输任务").waitFor();
    assert.equal(await page.locator("#show-transfers").isVisible(), false);
    await setClipboard([]);
    await pane.locator(".file-row").first().waitFor();
    await list.click({ button: "right", position: { x: 40, y: 20 } });
    await pane.getByRole("button", { name: /粘贴并上传/ }).click();
    await page.getByText("剪贴板中没有可上传的本地文件或文件夹。").waitFor();
    assert.equal((await calls("sftp_inspect_upload")).length, 1);
    await setClipboard(["D:\\继续验证.txt"]);
    await path.fill("/release");
    await path.press("Enter");
    await pane.locator(".file-row").first().waitFor();
    await list.click({ button: "right", position: { x: 40, y: 20 } });
    await pane.getByRole("button", { name: /粘贴并上传/ }).click();
    await pane.getByText("继续验证.txt", { exact: true }).waitFor();
    assert.equal(
      (await calls("sftp_inspect_upload")).at(-1).directory,
      "/release",
    );
    const before = (await calls("sftp_inspect_upload")).length;
    const beforeClipboard = (await calls("sftp_clipboard_paths")).length;
    await setClipboard(["D:\\不能传到旧标签.txt"], 400);
    await list.focus();
    await page.keyboard.press("Control+V");
    await page.waitForFunction((before) => {
      const output = document.querySelector("#fixture-output");
      return (
        JSON.parse(output.textContent).filter(
          (item) => item.cmd === "sftp_clipboard_paths",
        ).length > before
      );
    }, beforeClipboard);
    await page.locator("#tabs [data-tab]").first().click();
    await pane.waitFor({ state: "hidden" });
    await page.waitForTimeout(450);
    assert.equal((await calls("sftp_inspect_upload")).length, before);
    assert.deepEqual(errors, []);
    console.log(
      "浏览器回归通过：Ctrl+V 和右键粘贴、纯文本/空剪贴板、编辑框不误触、混合上传、目录默认折叠/展开、失败继续、成功自动移除、目录切换后的上传目标、切到终端后取消挂起的粘贴。",
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
