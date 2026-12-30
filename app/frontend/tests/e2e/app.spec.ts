import { expect, test, type Page } from '@playwright/test';

/** Fresh workspace state: clear persisted data, reload and wait for the app shell. */
async function resetWorkspace(page: Page, path = '/') {
  await page.goto(path);
  await page.evaluate(async () => {
    window.localStorage.clear();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('atoms-workspace');
      const timer = window.setTimeout(() => reject(new Error('删除 IndexedDB 超时')), 5000);
      request.onsuccess = () => {
        window.clearTimeout(timer);
        resolve();
      };
      request.onerror = () => {
        window.clearTimeout(timer);
        resolve();
      };
    });
  });
  await page.goto(path);
  await expect(page.locator('body')).toBeVisible();
}

/** 等待工作区快照（throttle 后的 IndexedDB / localStorage 回退）包含指定内容，替代固定 sleep。 */
async function waitForPersisted(page: Page, needle: string) {
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const local = window.localStorage.getItem('atoms.multiagent.v1') ?? '';
        const idb = await new Promise<string>((resolve) => {
          const request = indexedDB.open('atoms-workspace');
          request.onerror = () => resolve('');
          request.onsuccess = () => {
            const db = request.result;
            try {
              const tx = db.transaction('snapshots', 'readonly');
              const get = tx.objectStore('snapshots').get('main');
              get.onsuccess = () => {
                db.close();
                resolve(typeof get.result === 'string' ? get.result : '');
              };
              get.onerror = () => {
                db.close();
                resolve('');
              };
            } catch {
              db.close();
              resolve('');
            }
          };
        });
        return `${local}\n${idb}`;
      }),
    )
    .toContain(needle);
}

async function answerQuestionsWithSkip(page: Page, count: number, timeout = 90_000) {
  for (let i = 0; i < count; i += 1) {
    const skip = page.getByRole('button', { name: '全部跳过' });
    await skip.waitFor({ state: 'visible', timeout });
    await skip.click();
    await expect(skip).toHaveCount(0);
  }
}

test.describe('多智能体协作工作台主流程', () => {
  test('样例会话：打开文件、运行、终端命令、全屏切换与刷新恢复', async ({ page }) => {
    await resetWorkspace(page, '/sessions/ses_demo');

    // Seeded conversation renders timeline, status and info panel.
    await expect(page.getByRole('heading', { name: '多智能体协作初版方案' })).toBeVisible();
    await expect(page.getByText('已完成').first()).toBeVisible();

    // Open a deliverable file in the code panel.
    await page.getByRole('tab', { name: /文件/ }).click();
    await page.getByRole('button', { name: '在代码面板打开 调研报告.md' }).click();
    const codePanel = page.getByTestId('code-panel');
    await expect(codePanel).toBeVisible();
    await expect(codePanel.getByRole('tab', { name: /调研报告.md/ })).toBeVisible();
    await expect(codePanel.getByTestId('code-panel-body')).toContainText('调研报告');

    // File tree: folders can be collapsed/expanded and files opened from the tree.
    const tree = codePanel.getByTestId('file-tree');
    await expect(tree).toBeVisible();
    await expect(tree.getByRole('button', { name: '打开文件 docs/调研报告.md' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await tree.getByRole('button', { name: '打开文件 rust-backend/src/models.rs' }).click();
    await expect(codePanel.getByRole('tab', { name: /models.rs/ })).toBeVisible();
    await expect(codePanel.getByTestId('code-panel-body')).toContainText('pub struct Task');
    await tree.getByRole('button', { name: '收起目录 rust-backend' }).click();
    await expect(tree.getByRole('button', { name: '打开文件 rust-backend/src/models.rs' })).toHaveCount(0);
    await tree.getByRole('button', { name: '展开目录 rust-backend' }).click();
    await expect(tree.getByRole('button', { name: '打开文件 rust-backend/src/models.rs' })).toBeVisible();

    // Back to the markdown report for the preview / run flow below.
    await codePanel.getByRole('tab', { name: /调研报告.md/ }).click();

    // Markdown preview toggle.
    await codePanel.getByRole('button', { name: '预览' }).click();
    await expect(codePanel.getByRole('heading', { name: '调研报告' })).toBeVisible();
    await codePanel.getByRole('button', { name: '源码' }).click();

    // Manual edit & save updates the file content and records a new version.
    await codePanel.getByRole('button', { name: '编辑文件' }).click();
    const codeEditor = codePanel.getByLabel('编辑文件内容');
    await codeEditor.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText('# 调研报告\n\n已手动编辑');
    await codePanel.getByRole('button', { name: '保存文件内容' }).click();
    await expect(codePanel.getByTestId('code-panel-body')).toContainText('已手动编辑');

    // Run the file inside the sandbox (mock stream when no container runtime is available).
    await codePanel.getByRole('button', { name: '运行当前文件' }).click();
    const dock = page.getByTestId('sandbox-dock');
    await expect(dock).toBeVisible();
    await expect(dock.getByRole('tab', { name: /终端/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('run-status')).toContainText('运行成功', { timeout: 20_000 });
    await expect(page.getByTestId('terminal-output')).toContainText('调研报告.md');

    // Run output is merged into the terminal; continue with `ls`, verify output and clear.
    const terminal = page.getByTestId('terminal-panel');
    await expect(terminal).toBeVisible();
    const input = page.getByLabel('终端命令输入');
    await input.fill('ls');
    await page.getByRole('button', { name: '执行命令' }).click();
    const terminalOutput = page.getByTestId('terminal-output');
    await expect(terminalOutput).toContainText('docs/', { timeout: 15_000 });
    await expect(terminalOutput).toContainText('docs/调研报告.md');
    await expect(input).toHaveAttribute('placeholder', /输入命令/, { timeout: 10_000 });

    // Command history: ArrowUp recalls the last command, Tab / click complete suggestions.
    await input.focus();
    await page.keyboard.press('ArrowUp');
    await expect(input).toHaveValue('ls');
    await input.fill('ca');
    await expect(page.getByTestId('terminal-suggestions').getByRole('option', { name: 'cat' })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(input).toHaveValue('cat');
    await input.fill('cat 调');
    await page.getByTestId('terminal-suggestions').getByRole('option', { name: 'cat 调研报告.md' }).click();
    await expect(input).toHaveValue('cat 调研报告.md');
    await input.fill('');

    // Fullscreen: toggle on, confirm the hint, exit with Esc.
    await page.getByRole('button', { name: '全屏显示' }).click();
    await expect(dock).toHaveAttribute('data-fullscreen', 'true');
    await expect(terminal).toHaveAttribute('data-fullscreen', 'true');
    await expect(page.getByText('全屏模式 · 按 Esc 退出')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dock).toHaveAttribute('data-fullscreen', 'false');

    // Collapse the dock, then reload: persisted workspace restores editor tabs and terminal lines.
    await page.getByRole('button', { name: '收起运行与终端面板' }).click();
    await expect(dock).toHaveCount(0);
    await waitForPersisted(page, '已手动编辑');
    await waitForPersisted(page, 'docs/调研报告.md');
    await page.reload();
    await expect(page.getByRole('heading', { name: '多智能体协作初版方案' })).toBeVisible();
    await expect(page.getByTestId('code-panel')).toBeVisible();
    await expect(page.getByTestId('code-panel-body')).toContainText('已手动编辑');
    await page.getByRole('button', { name: '打开终端' }).click();
    await expect(page.getByTestId('terminal-output')).toContainText('docs/调研报告.md');

    // The terminal dock fills the column between the session header and the composer.
    await expect(dock).toHaveAttribute('data-dock-layout', 'fill');
    await expect(page.getByLabel('会话消息时间线')).toBeHidden();
    const dockBox = await dock.boundingBox();
    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    expect(dockBox).not.toBeNull();
    if (dockBox && viewport) {
      expect(dockBox.height / viewport.height).toBeGreaterThan(0.45);
      expect(dockBox.y + dockBox.height).toBeLessThanOrEqual(viewport.height + 1);
    }

    // Clearing the terminal wipes the persisted transcript.
    await page.getByRole('button', { name: '清屏' }).click();
    await expect(page.getByTestId('terminal-output')).toContainText('已连接到会话沙箱容器');
  });

  test('首页发送需求：流式协作、提问卡片、指派卡片、代码面板、运行、终端与刷新恢复', async ({ page }) => {
    test.setTimeout(240_000);
    await resetWorkspace(page, '/');

    // Landing page: submit a requirement from the hero composer.
    const textarea = page.locator('#composer-home');
    await expect(textarea).toBeVisible();
    await textarea.fill('帮我做一个 Rust + React 的多智能体协作工作台');
    await page.getByRole('button', { name: '发送需求' }).click();
    await expect(page).toHaveURL(/\/sessions\/ses_[a-z0-9]+/);

    // The run starts and the lead asks the first clarification question.
    await expect(page.getByRole('button', { name: '全部跳过' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('初版希望优先交付什么？')).toBeVisible();
    await answerQuestionsWithSkip(page, 1);

    // Assignment cards appear as the lead dispatches sub-agents.
    const assignmentCard = page.getByTestId('assignment-card').first();
    await assignmentCard.waitFor({ state: 'visible', timeout: 30_000 });
    await expect(assignmentCard).toContainText('指派：');

    // The code panel opens automatically while the research agent streams a file.
    const codePanel = page.getByTestId('code-panel');
    await codePanel.waitFor({ state: 'visible', timeout: 40_000 });
    await expect(codePanel.getByRole('tab', { name: /调研报告\.md/ })).toBeVisible();
    await expect(codePanel.getByTestId('code-panel-body')).toContainText('调研报告', { timeout: 30_000 });

    // Tool calls render under the sub-agent message.
    await expect(page.getByTestId('tool-call-list').first()).toBeVisible({ timeout: 30_000 });

    // The second clarification (after review) is skipped as well.
    await answerQuestionsWithSkip(page, 1);

    // The run finishes: header badge flips to 已完成 and a summary message is present.
    await expect(page.getByText('已完成').first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByText('本次协作已完成', { exact: false }).first()).toBeVisible();

    // Run the active artifact in the sandbox (output merges into the terminal).
    await codePanel.getByRole('button', { name: '运行当前文件' }).click();
    await expect(page.getByTestId('sandbox-dock')).toBeVisible();
    await expect(page.getByTestId('run-status')).toContainText(/运行成功|运行失败/, {
      timeout: 20_000,
    });

    // Terminal: unknown command reports not found, then a valid command succeeds.
    const input = page.getByLabel('终端命令输入');
    await input.fill('whoami');
    await page.getByRole('button', { name: '执行命令' }).click();
    const terminalOutput = page.getByTestId('terminal-output');
    await expect(terminalOutput).toContainText('root', { timeout: 15_000 });
    await expect(input).toHaveAttribute('placeholder', /输入命令/, { timeout: 10_000 });
    await input.fill('foobar');
    await page.getByRole('button', { name: '执行命令' }).click();
    await expect(terminalOutput).toContainText('sh: 1: foobar: not found', { timeout: 15_000 });

    // Fullscreen toggle and Esc.
    await page.getByRole('button', { name: '全屏显示' }).click();
    await expect(page.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'false');

    // Reload: the new session and its deliverables are restored from local persistence.
    await waitForPersisted(page, '本次协作已完成');
    await page.reload();
    // 首条长消息经总结后成为会话标题（侧栏与页头同步）。
    await expect(page.getByRole('heading', { name: /Rust React 多智能体协作/ })).toBeVisible();
    await page.getByRole('tab', { name: /文件/ }).click();
    await expect(page.getByText('调研报告.md').first()).toBeVisible();
    await page.getByRole('button', { name: '打开终端' }).click();
    await expect(page.getByTestId('terminal-output')).toContainText('root');
  });

  test('首条消息不超过 10 个词时直接作为会话标题', async ({ page }) => {
    await resetWorkspace(page, '/');

    const textarea = page.locator('#composer-home');
    await textarea.fill('做一个工作台');
    await page.getByRole('button', { name: '发送需求' }).click();
    await expect(page).toHaveURL(/\/sessions\/ses_[a-z0-9]+/);

    // 短句不经过总结，原文直接成为会话标题。
    await expect(page.getByRole('heading', { name: '做一个工作台' })).toBeVisible();
  });

  test.describe('会话导出', () => {
    test('页头导出菜单可下载 Markdown 与 JSON 归档', async ({ page }) => {
      await resetWorkspace(page, '/sessions/ses_demo');
      await expect(page.getByRole('heading', { name: '多智能体协作初版方案' })).toBeVisible();

      const trigger = page.getByRole('button', { name: '导出会话' });
      await trigger.click();

      const [mdDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: /导出为 Markdown/ }).click(),
      ]);
      expect(mdDownload.suggestedFilename()).toBe('多智能体协作初版方案.md');
      const mdPath = await mdDownload.path();
      expect(mdPath).not.toBeNull();
      const { readFile } = await import('node:fs/promises');
      const mdText = await readFile(mdPath!, 'utf-8');
      expect(mdText).toContain('# 多智能体协作初版方案');
      expect(mdText).toContain('## 任务清单');
      expect(mdText).toContain('docs/调研报告.md');

      await trigger.click();
      const [jsonDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('menuitem', { name: /导出为 JSON/ }).click(),
      ]);
      expect(jsonDownload.suggestedFilename()).toBe('多智能体协作初版方案.json');
      const jsonPath = await jsonDownload.path();
      const jsonText = await readFile(jsonPath!, 'utf-8');
      const parsed = JSON.parse(jsonText);
      expect(parsed.session.id).toBe('ses_demo');
      expect(parsed.messages.length).toBeGreaterThan(0);
      expect(parsed.files).toHaveLength(4);
    });
  });

  test.describe('窄视口会话页布局', () => {
    test.use({ viewport: { width: 887, height: 766 } });

    test('信息面板只有一个切换入口，展开后面板铺满内容区且时间线让位', async ({ page }) => {
      await resetWorkspace(page, '/sessions/ses_demo');

      // No duplicate tab rows: the drawer panel is closed and the info aside is hidden at this width.
      await expect(page.getByRole('tab')).toHaveCount(0);
      const switcher = page.getByRole('group', { name: '信息面板切换' });
      await expect(switcher.getByRole('button', { name: /^过程 5$/ })).toBeVisible();

      const header = page.locator('main section header');
      const composerArea = page.locator('#composer-compact').locator('xpath=ancestor::div[contains(@class,"shrink-0")][1]');
      const headerBox = await header.boundingBox();
      const composerBox = await composerArea.boundingBox();
      expect(headerBox).not.toBeNull();
      expect(composerBox).not.toBeNull();

      await switcher.getByRole('button', { name: /^过程 5$/ }).click();
      const panel = page.getByTestId('mobile-info-panel');
      await expect(panel).toBeVisible();
      await expect(page.getByLabel('会话消息时间线')).toBeHidden();
      await expect(panel.getByRole('tab')).toHaveCount(0);
      await expect(panel.getByText('协作进度')).toBeVisible();

      // The panel fills the whole area between the header and the composer.
      const panelBox = await panel.boundingBox();
      expect(panelBox).not.toBeNull();
      if (panelBox && headerBox && composerBox) {
        expect(Math.abs(panelBox.y - (headerBox.y + headerBox.height))).toBeLessThanOrEqual(1);
        expect(Math.abs(panelBox.y + panelBox.height - composerBox.y)).toBeLessThanOrEqual(1);
        expect(panelBox.width).toBeGreaterThanOrEqual(886);
      }
      // No horizontal overflow of the document or the header switch row.
      const overflow = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        header: (() => {
          const el = document.querySelector('main section header');
          return el ? el.scrollWidth - el.clientWidth : 0;
        })(),
      }));
      expect(overflow.doc).toBeLessThanOrEqual(0);
      expect(overflow.header).toBeLessThanOrEqual(0);

      // Switching tabs updates the drawer; closing restores the timeline.
      await switcher.getByRole('button', { name: /^文件 4$/ }).click();
      await expect(panel.getByRole('list', { name: '产出文件列表' })).toBeVisible();
      await switcher.getByRole('button', { name: /^文件 4$/ }).click();
      await expect(panel).toHaveCount(0);
      await expect(page.getByLabel('会话消息时间线')).toBeVisible();

      // Opening the terminal occupies the content area and hides the drawer.
      await switcher.getByRole('button', { name: /^过程 5$/ }).click();
      await expect(panel).toBeVisible();
      await page.getByRole('button', { name: '打开终端' }).click();
      await expect(panel).toHaveCount(0);
      await expect(page.getByTestId('sandbox-dock')).toBeVisible();
      await expect(page.getByTestId('terminal-panel')).toBeVisible();
    });
  });

  test.describe('连接设置页', () => {
    test('可测试后端连接（成功与失败）、保存地址并恢复默认', async ({ page }) => {
      await resetWorkspace(page, '/settings');
      await expect(page.getByRole('heading', { name: '连接设置' })).toBeVisible();
      await expect(page.getByTestId('connection-mode')).toContainText('本地演示（mock）');

      await page.route('**/api/health', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            service: 'multiagent-backend',
            llm_mode: 'mock',
            sandbox_runtime: 'none',
            sandbox_image: 'rust:latest',
          }),
        });
      });

      // 测试连接会继续访问受保护接口验证访问令牌。
      await page.route('**/api/projects', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([]),
        });
      });

      const input = page.getByLabel('后端地址');
      await input.fill('http://127.0.0.1:8080');
      await page.getByRole('button', { name: '测试连接' }).click();

      const result = page.getByTestId('connection-result');
      await expect(result).toHaveAttribute('data-status', 'ok');
      await expect(result).toContainText('连接成功');
      await expect(result).toContainText('mock');
      await expect(result).toContainText('none');

      // 未保存前仍为本地演示。
      await expect(page.getByTestId('connection-mode')).toContainText('本地演示（mock）');

      await page.getByRole('button', { name: '保存并应用' }).click();
      await expect(page.getByTestId('connection-mode')).toContainText('远端后端');
      await expect(page.getByTestId('current-endpoint')).toContainText(
        'http://127.0.0.1:8080/api/ag-ui',
      );

      // 恢复默认后回到本地演示，不再访问后端。
      await page.getByRole('button', { name: '恢复默认', exact: true }).click();
      await expect(page.getByTestId('connection-mode')).toContainText('本地演示（mock）');

      // 后端不可达时的失败提示。
      await page.unroute('**/api/health');
      await page.route('**/api/health', async (route) => {
        await route.fulfill({ status: 503, body: 'unavailable' });
      });
      await input.fill('http://127.0.0.1:8080');
      await page.getByRole('button', { name: '测试连接' }).click();
      await expect(result).toHaveAttribute('data-status', 'error');
      await expect(result).toContainText('连接失败');
      await expect(result).toContainText('HTTP 503');
      await expect(result).toContainText('cargo run');
    });
  });
});
