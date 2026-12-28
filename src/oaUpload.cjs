const fs = require("fs");
const path = require("path");

const request = JSON.parse(process.env.AE_OA_REQUEST_JSON || "{}");

function log(message, extra) {
  if (request.logPath) {
    fs.mkdirSync(path.dirname(request.logPath), { recursive: true });
    fs.appendFileSync(
      request.logPath,
      `${new Date().toISOString()} ${extra === undefined ? message : `${message} ${JSON.stringify(extra)}`}\n`,
      "utf8"
    );
  }
  console.log(extra === undefined ? `[oa] ${message}` : `[oa] ${message} ${JSON.stringify(extra)}`);
}

function writeResult(data) {
  if (!request.resultPath) return;
  fs.mkdirSync(path.dirname(request.resultPath), { recursive: true });
  fs.writeFileSync(request.resultPath, JSON.stringify(data, null, 2), "utf8");
}

async function waitForCommand() {
  while (request.waitForConfirm || request.resumeOnly) {
    if (request.commandPath && fs.existsSync(request.commandPath)) {
      return JSON.parse(fs.readFileSync(request.commandPath, "utf8"));
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

async function setNativeValue(page, selector, value) {
  await page.locator(selector).waitFor({ state: "attached", timeout: 15000 });
  await page.$eval(
    selector,
    (el, val) => {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.dispatchEvent(new Event("blur", { bubbles: true }));
      if (window.WfForm && typeof window.WfForm.changeFieldValue === "function" && el.id) {
        try { window.WfForm.changeFieldValue(el.id, { value: val }); } catch (e) {}
      }
    },
    value
  );
}

async function clickSelectByField(page, fieldId, label, hiddenValue) {
  // OA uses two different widgets: ant-select dropdowns and browser/search pickers.
  // For browser fields (notably 盖章主体=field11655), writing the hidden value is
  // insufficient because OA does not update dependent fields such as 公章管理员/盖章地点.
  // Select through the picker UI first, then verify/fill the hidden field as a fallback.
  const browserButton = page.locator(`#${fieldId}span button, .${fieldId}_swapDiv .wea-associative-search button`).first();
  if ((await browserButton.count().catch(() => 0)) > 0 && (await browserButton.isVisible().catch(() => false))) {
    await browserButton.click({ force: true, timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(800);
    const exact = page.locator(`text=${label}`).last();
    if ((await exact.count().catch(() => 0)) > 0) {
      await exact.dblclick({ force: true, timeout: 8000 }).catch(async () => {
        await exact.click({ force: true, timeout: 8000 }).catch(() => {});
      });
      await page.waitForTimeout(1200);
      const browserValue = await page.locator(`#${fieldId}`).inputValue().catch(() => "");
      const browserText = await page.locator(`.${fieldId}_swapDiv`).innerText().catch(() => "");
      if (browserValue || browserText.includes(label)) return;
    }
  }

  const wrapper = page.locator(`.${fieldId}_swapDiv .ant-select-selection`).first();
  if ((await wrapper.count()) > 0 && (await wrapper.isVisible().catch(() => false))) {
    await wrapper.click({ force: true, timeout: 5000 }).catch(() => {});
    await page.keyboard.type(label, { delay: 10 }).catch(() => {});
    await page.waitForTimeout(500);
    const option = page
      .locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-dropdown-menu-item", { hasText: label })
      .last();
    if ((await option.count()) > 0) await option.click({ force: true, timeout: 5000 }).catch(() => {});
  }
  if (hiddenValue !== undefined && (await page.locator(`#${fieldId}`).count()) > 0) {
    const currentValue = await page.locator(`#${fieldId}`).inputValue().catch(() => "");
    if (!currentValue) await setNativeValue(page, `#${fieldId}`, hiddenValue);
  }
}

async function clickFirstExistingSelect(page, choices, label) {
  for (const { fieldId, hiddenValue } of choices) {
    if ((await page.locator(`#${fieldId}`).count().catch(() => 0)) === 0) continue;
    await clickSelectByField(page, fieldId, label, hiddenValue);
    const value = await page.locator(`#${fieldId}`).inputValue().catch(() => "");
    const visibleText = await page.locator(`.${fieldId}_swapDiv`).innerText().catch(() => "");
    if (value === String(hiddenValue) || visibleText.includes(label)) return fieldId;
  }
  throw new Error(`未找到可填写字段：${label}`);
}

async function findSelectFieldByLabel(page, labelPattern) {
  return page.evaluate((patternSource) => {
    const pattern = new RegExp(patternSource);
    const normalize = (text) => String(text || "").replace(/\s+/g, "");
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const inputs = Array.from(document.querySelectorAll('input[id^="field"]'));
    for (const input of inputs) {
      const id = input.id;
      const wrapper = document.querySelector(`.${id}_swapDiv`);
      const scope = input.closest("tr,.wea-form-item,.ant-row,.field-item,.wea-new-layout-form-item") || input.parentElement;
      const text = normalize(scope?.innerText || wrapper?.parentElement?.innerText || "");
      if (pattern.test(text) && wrapper && visible(wrapper)) return id;
    }
    const labels = Array.from(document.querySelectorAll("td,div,span,label")).filter((el) => pattern.test(normalize(el.innerText || el.textContent)));
    for (const label of labels) {
      const scope = label.closest("tr,.wea-form-item,.ant-row,.field-item,.wea-new-layout-form-item") || label.parentElement;
      const input = scope?.querySelector('input[id^="field"]');
      if (input?.id && document.querySelector(`.${input.id}_swapDiv`)) return input.id;
    }
    return "";
  }, labelPattern.source);
}

async function clickSelectByLabel(page, labelPattern, optionLabel, hiddenValue) {
  const fieldId = await findSelectFieldByLabel(page, labelPattern);
  if (!fieldId) throw new Error(`未找到 OA 字段：${labelPattern}`);
  await clickSelectByField(page, fieldId, optionLabel, hiddenValue);
  const value = await page.locator(`#${fieldId}`).evaluate((el) => el.value).catch(() => "");
  const visibleText = await page.locator(`.${fieldId}_swapDiv`).innerText().catch(() => "");
  if ((hiddenValue === undefined || value !== String(hiddenValue)) && !visibleText.includes(optionLabel)) {
    throw new Error(`OA 字段 ${fieldId} 未成功填为 ${optionLabel}`);
  }
  return fieldId;
}

async function assertSelectByLabel(page, labelPattern, optionLabel, hiddenValue) {
  const fieldId = await findSelectFieldByLabel(page, labelPattern);
  if (!fieldId) throw new Error(`未找到 OA 字段：${labelPattern}`);
  const value = await page.locator(`#${fieldId}`).evaluate((el) => el.value).catch(() => "");
  const visibleText = await page.locator(`.${fieldId}_swapDiv`).innerText().catch(() => "");
  if ((hiddenValue === undefined || value !== String(hiddenValue)) && !visibleText.includes(optionLabel)) {
    throw new Error(`OA 字段 ${fieldId} 校验失败，期望 ${optionLabel}，实际 value=${value} text=${visibleText}`);
  }
  return fieldId;
}

async function waitForForm(page) {
  for (let i = 0; i < 180; i += 1) {
    const body = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
    if (body.includes("印章证照使用申请") && (await page.locator("#field11656").count().catch(() => 0))) return;
    const url = page.url();
    if (/ids\.corp|login|auth/.test(url)) log("please login OA as 李芊 in the opened Chrome window");
    if (i % 6 === 0) {
      log("form_probe", {
        url,
        title: await page.title().catch(() => ""),
        hasTitle: body.includes("印章证照使用申请"),
        hasDetailField: await page.locator("#field11642_0").count().catch(() => 0),
        bodySnippet: body.replace(/\s+/g, " ").slice(0, 240),
      });
    }
    await page.waitForTimeout(5000);
  }
  throw new Error("Timed out waiting for OA form");
}

async function waitForDetailRow(page, rowIndex) {
  const selector = `#field11642_${rowIndex}`;
  for (let i = 0; i < 60; i += 1) {
    if ((await page.locator(selector).count().catch(() => 0)) > 0) return;
    if (i % 6 === 0) {
      log("detail_probe", {
        rowIndex,
        selector,
        indexnum0: await page.locator("#indexnum0").inputValue().catch(() => ""),
        bodySnippet: (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).replace(/\s+/g, " ").slice(-400),
      });
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`Timed out waiting for OA detail row ${rowIndex + 1}`);
}

async function waitForAttachment(page, rowIndex, name) {
  const deadline = Date.now() + 120000;
  let lastProbe = 0;
  while (Date.now() < deadline) {
    const attachmentId = await page.locator(`#field11647_${rowIndex} .wea-upload-list-item .wea-upload-move`).getAttribute("data-index").catch(() => "")
      || await page.locator(`#field11647_${rowIndex} .wea-upload-list-item [data-index]`).first().getAttribute("data-index").catch(() => "")
      || await page.locator(`#field11647_${rowIndex} input[type="hidden"]`).first().inputValue().catch(() => "")
      || await page.locator(`#field11647_${rowIndex}`).getAttribute("data-index").catch(() => "");
    const body = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
    if (attachmentId && body.includes(name)) return attachmentId;
    if (body.includes(name) && /[0-9.]+\s*[KMG]?B?\s*最大20M\/个/.test(body)) return `page-file-row-${rowIndex + 1}`;
    if (Date.now() - lastProbe > 10000) {
      lastProbe = Date.now();
      log("upload_probe", {
        rowIndex,
        name,
        attachmentId,
        uploadText: await page.locator(`#field11647_${rowIndex}`).innerText({ timeout: 2000 }).catch(() => ""),
        bodySnippet: body.replace(/\s+/g, " ").slice(-600),
      });
    }
    await page.waitForTimeout(250);
  }
  return "";
}

async function ensureRows(page, count) {
  // Some OA create pages render the detail table with zero rows; add the first row explicitly.
  if ((await page.locator(`#field11642_0`).count().catch(() => 0)) === 0) {
    const firstAdd = page.locator('#addbutton0, [id^="addbutton"]').first();
    if ((await firstAdd.count().catch(() => 0)) > 0) {
      await firstAdd.click({ force: true, timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(500);
    }
  }
  await waitForDetailRow(page, 0);
  for (let i = 1; i < count; i += 1) {
    if ((await page.locator(`#field11642_${i}`).count()) > 0) continue;
    await page.locator(`#field11642_${i - 1}`).scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(500);
    await page.mouse.wheel(0, 700).catch(() => {});
    await page.waitForTimeout(500);
    const clicked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('[id^="addbutton"], .detailButtonDiv .detailBtn[title="添加"], i.icon-coms-AddTo, .icon-coms-AddTo'));
      const visible = buttons.find((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      });
      if (visible) {
        visible.click();
        return true;
      }
      return false;
    }).catch(() => false);
    if (!clicked) {
      const buttons = await page.locator('[id^="addbutton"], .detailButtonDiv .detailBtn[title="添加"]').all();
      const visible = [];
      for (const button of buttons) {
        if (await button.isVisible().catch(() => false)) visible.push(button);
      }
      if (!visible.length) throw new Error(`未找到可见的 OA 明细添加按钮，目标行 ${i + 1}`);
      await visible[visible.length - 1].click({ force: true, timeout: 10000 }).catch(() => {});
    }
    await waitForDetailRow(page, i);
  }
}

async function fillAndUpload(page, files, supplier) {
  const operations = [
    `盖章主体：${supplier}`,
    "对方需盖章：否",
    "操作类型：盖章",
    "处理方式：线上处理",
    "发送方式：扫描发送",
    "是否用于第三方账号/渠道开通：否",
  ];
  await clickFirstExistingSelect(page, [
    { fieldId: "field11655", hiddenValue: supplier.includes("渡舟") ? "142488" : "028A" },
    { fieldId: "field19551", hiddenValue: supplier.includes("渡舟") ? "142488" : "90284" },
  ], supplier);
  const subjectText = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  if (!subjectText.includes(supplier)) throw new Error(`OA 盖章主体未显示为 ${supplier}，已暂停避免提交空主体`);
  if (request.expectedApplicant && !subjectText.includes(request.expectedApplicant)) {
    throw new Error(`OA 申请人不是 ${request.expectedApplicant}，已暂停避免提交到错误账号`);
  }
  if (request.expectedApplicant) operations.unshift(`申请人：${request.expectedApplicant}`);
  if ((await page.locator("#field16979").count().catch(() => 0)) > 0) {
    const locationValue = await page.locator("#field16979").inputValue().catch(() => "");
    if (!locationValue) await setNativeValue(page, "#field16979", "北京");
  }
  await clickFirstExistingSelect(page, [
    { fieldId: "field19545", hiddenValue: "1" },
    { fieldId: "field19550", hiddenValue: "1" },
  ], "否");
  await clickFirstExistingSelect(page, [{ fieldId: "field11656", hiddenValue: "0" }], "盖章");
  await clickFirstExistingSelect(page, [{ fieldId: "field11659", hiddenValue: "0" }], "线上处理");
  await clickFirstExistingSelect(page, [
    { fieldId: "field11660", hiddenValue: "0" },
    { fieldId: "field19546", hiddenValue: "0" },
  ], "扫描发送");
  await clickFirstExistingSelect(page, [
    { fieldId: "field13259", hiddenValue: "0" },
    { fieldId: "field11672", hiddenValue: "0" },
  ], "否");
  await clickSelectByLabel(page, /是否用于数字证书|CA证书|电子章/, "否");
  await assertSelectByLabel(page, /是否用于数字证书|CA证书|电子章/, "否");
  operations.push("是否用于数字证书（CA证书）授权书并申请电子章：否");
  await ensureRows(page, files.length);

  const results = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const name = path.basename(file);
    await clickSelectByField(page, `field11640_${i}`, "公章", "0");
    await clickSelectByField(page, `field11639_${i}`, "其他文件", "3");
    await setNativeValue(page, `#field11642_${i}`, name);
    await setNativeValue(page, `#field11646_${i}`, name);
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 15000 });
    await page.locator(`[id^="browsebtn_field11647_${i}"]`).first().click({ force: true });
    const chooser = await chooserPromise;
    await chooser.setFiles(file);
    const attachmentId = await waitForAttachment(page, i, name);
    if (!attachmentId) {
      throw new Error(`OA upload verification failed for ${name}`);
    }
    results.push({ file, name, attachmentId });
    operations.push(`明细 ${i + 1}：公章 / 其他文件 / ${name} / 附件ID ${attachmentId}`);
  }
  return { attachments: results, operations };
}

async function submit(page) {
  const beforeUrl = page.url();
  const requiredProbe = await page.evaluate(() => {
    try {
      const first = window.WfForm?.getFirstRequiredEmptyField?.();
      const ok = window.WfForm?.verifyFormRequired?.(true, true);
      return { first, ok };
    } catch (error) {
      return { error: String(error && (error.stack || error.message) || error) };
    }
  }).catch((error) => ({ error: error.message }));
  log("required_probe", requiredProbe);
  let clicked = await page.evaluate(() => {
    try {
      if (window.WfForm && typeof window.WfForm.doSubmit === "function") {
        window.WfForm.doSubmit("1");
        return true;
      }
    } catch (error) {
      console.error("WfForm.doSubmit failed", error);
    }
    return false;
  }).catch(() => false);
  const submitCandidates = clicked ? [] : await page.locator('button,a,[role="button"]', { hasText: /提\s*交/ }).all();
  for (const button of submitCandidates) {
    const id = await button.getAttribute("id").catch(() => "");
    if (id === "feedbackBtn") continue;
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(300);
    await button.click({ force: true, timeout: 10000 }).catch(async () => {
      await button.evaluate((el) => el.click()).catch(() => {});
    });
    clicked = true;
    break;
  }
  if (!clicked) {
    clicked = await page.evaluate(() => {
      const norm = (text) => String(text || "").replace(/\s+/g, "");
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      };
      const buttons = Array.from(document.querySelectorAll('button,a,[role="button"]'));
      const submitButton = buttons.find((el) => {
        if (!visible(el)) return false;
        if ((el.id || "") === "feedbackBtn") return false;
        const text = norm(el.innerText || el.textContent || el.getAttribute("title") || el.getAttribute("aria-label"));
        const help = norm(el.getAttribute("title") || el.getAttribute("aria-label") || el.getAttribute("help"));
        return text === "提交" || help === "提交";
      });
      if (!submitButton) return false;
      submitButton.scrollIntoView({ block: "center", inline: "center" });
      submitButton.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      submitButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      submitButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      submitButton.click();
      return true;
    });
  }
  if (clicked) {
      await page.waitForTimeout(1500);
      for (let i = 0; i < 4; i += 1) {
        const confirm = page
          .locator('.ant-modal button.ant-btn-primary, .ant-confirm button.ant-btn-primary, .ant-modal-content button.ant-btn-primary', { hasText: /确\s*定|确认|是|提交/ })
          .last();
        if ((await confirm.count().catch(() => 0)) === 0) break;
        await confirm.click({ force: true }).catch(async () => {
          await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('.ant-modal button.ant-btn-primary, .ant-confirm button.ant-btn-primary, .ant-modal-content button.ant-btn-primary'));
            const btn = buttons.find((item) => /确\s*定|确认|是|提交/.test(item.innerText || item.textContent || ""));
            if (btn) btn.click();
          }).catch(() => {});
        });
        await page.waitForTimeout(1800);
      }
      await page.waitForTimeout(10000);
      const body = await page.locator("body").innerText({ timeout: 10000 }).catch(() => "");
      const requestNo = body.match(/YDYZ\d+/)?.[0] || "";
      const requestid = page.url().match(/[?&]requestid=(\d+)/)?.[1] || "";
      const success = requestNo || (requestid && !page.url().includes("iscreate=1")) || /提交成功|流程已提交|已提交成功/.test(body);
      if (!success) {
        log("submit_probe", {
          beforeUrl,
          afterUrl: page.url(),
          bodySnippet: body.replace(/\s+/g, " ").slice(-1200),
        });
      }
      if (!success) throw new Error("OA 点击提交后未检测到真实提交成功信号");
      return { beforeUrl, afterUrl: page.url(), requestNo, requestid };
  }
  throw new Error("未找到 OA 提交按钮");
}


(async () => {
  const { createRequire } = require("module");
  const requirePlaywright = createRequire(
    path.resolve(request.workspace, ".playwright-proxy/playwright/package.json")
  );
  const playwrightEntry = path.resolve(request.workspace, ".playwright-proxy/playwright");
  const { chromium } = requirePlaywright(playwrightEntry);
  if (!request.files?.length) throw new Error("No files to upload");
  log("START", { supplier: request.supplier, files: request.files });
  const profile = path.resolve(request.workspace, request.oaBrowserProfile);
  log("launch", { profile, chrome: request.oaChromeExe });
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    executablePath: request.oaChromeExe,
    viewport: { width: 1440, height: 950 },
    acceptDownloads: true,
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(20000);
  log("goto", { url: request.oaWorkflowUrl });
  await page.goto(request.oaWorkflowUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  log("waitForForm", { url: page.url() });
  await waitForForm(page);
  if (request.resumeOnly) {
    const command = await waitForCommand();
    if (command?.action === "submit") {
      const submitResult = await submit(page);
      writeResult({
        status: "submitted",
        draftId: request.draftId,
        supplier: request.supplier,
        attachments: request.attachments || [],
        screenshotPath: request.screenshotPath,
        operations: [...(request.operations || []), "已点击提交"],
        submitResult,
        requestNo: submitResult.requestNo,
        requestid: submitResult.requestid,
        submittedAt: new Date().toISOString(),
      });
    }
    return;
  }
  log("fillAndUpload");
  const { attachments, operations } = await fillAndUpload(page, request.files, request.supplier);
  if (request.screenshotPath) await page.screenshot({ path: request.screenshotPath, fullPage: true }).catch(() => {});
  writeResult({
    status: "waiting_confirm",
    draftId: request.draftId,
    supplier: request.supplier,
    attachments,
    screenshotPath: request.screenshotPath,
    operations,
    url: page.url(),
  });
  log("DONE_WAITING_CONFIRM", { supplier: request.supplier, attachments });
  if (!request.waitForConfirm) {
    const submitResult = await submit(page);
    writeResult({
      status: "submitted",
      draftId: request.draftId,
      supplier: request.supplier,
      attachments,
      screenshotPath: request.screenshotPath,
      operations: [...operations, "已点击提交"],
      submitResult,
      requestNo: submitResult.requestNo,
      requestid: submitResult.requestid,
      submittedAt: new Date().toISOString(),
    });
    return;
  }
  const command = await waitForCommand();
  if (command?.action === "submit") {
    const submitResult = await submit(page);
    writeResult({
      status: "submitted",
      draftId: request.draftId,
      supplier: request.supplier,
      attachments,
      screenshotPath: request.screenshotPath,
      operations: [...operations, "已点击提交"],
      submitResult,
      requestNo: submitResult.requestNo,
      requestid: submitResult.requestid,
      submittedAt: new Date().toISOString(),
    });
  }
})().catch((error) => {
  log("ERROR", { error: error.stack || error.message });
  console.error(`[oa] ERROR ${error.stack || error.message}`);
  writeResult({ status: "failed", error: error.stack || error.message, draftId: request.draftId });
  process.exit(1);
});
