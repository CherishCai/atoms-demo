import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * Node 沙箱与 React 应用预览 e2e（真实后端）。
 *
 * 运行前置：后端已启动且启用容器运行时（Podman / Docker + Node 镜像）；
 * 真实模型用例还要求后端 `LLM_ENABLED=true` 且配置了可用 Key。
 *
 * E2E_REAL_BACKEND=1 E2E_BACKEND_URL=http://127.0.0.1:8080 \
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome \
 *   pnpm exec playwright test tests/e2e/react-preview.spec.ts
 */

const BACKEND_URL = (process.env.E2E_BACKEND_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
const REAL_E2E_ENABLED = process.env.E2E_REAL_BACKEND === '1';

const PROMPT_2048 =
  '请使用 React 生成一个可直接运行的 2048 小游戏，支持方向键移动、相同数字合并、分数统计和重新开始，并提供可交互的预览。';

interface BackendHealth {
  status: string;
  llm_mode?: string;
  sandbox_runtime?: string;
}

/** 固定 2048 产物：验证 Node 镜像选择、Vite 构建与预览交互链路，不依赖模型输出。 */
const FIXTURE_2048_APP = [
  "import { useEffect, useState } from 'react';",
  '',
  "type Dir = 'left' | 'right' | 'up' | 'down';",
  'type Board = number[][];',
  'const SIZE = 4;',
  'let seed = 2048;',
  'function random(): number {',
  '  seed = (seed * 1664525 + 1013904223) % 4294967296;',
  '  return seed / 4294967296;',
  '}',
  '',
  'function emptyBoard(): Board {',
  '  return Array.from({ length: SIZE }, () => Array<number>(SIZE).fill(0));',
  '}',
  '',
  'function addTile(board: Board): Board {',
  '  const next = board.map((row) => [...row]);',
  '  const empty: Array<[number, number]> = [];',
  '  next.forEach((row, r) => row.forEach((v, c) => { if (v === 0) empty.push([r, c]); }));',
  '  if (empty.length) {',
  '    const [r, c] = empty[Math.floor(random() * empty.length)];',
  '    next[r][c] = random() < 0.9 ? 2 : 4;',
  '  }',
  '  return next;',
  '}',
  '',
  'function initialBoard(): Board {',
  '  return addTile(addTile(emptyBoard()));',
  '}',
  '',
  'function lines(board: Board, dir: Dir): number[][] {',
  '  return Array.from({ length: SIZE }, (_, i) =>',
  '    Array.from({ length: SIZE }, (_, j) => {',
  "      if (dir === 'left') return board[i][j];",
  "      if (dir === 'right') return board[i][SIZE - 1 - j];",
  "      if (dir === 'up') return board[j][i];",
  '      return board[SIZE - 1 - j][i];',
  '    }),',
  '  );',
  '}',
  '',
  'function build(rows: number[][], dir: Dir): Board {',
  '  const board = emptyBoard();',
  '  rows.forEach((row, i) => row.forEach((value, j) => {',
  "    if (dir === 'left') board[i][j] = value;",
  "    else if (dir === 'right') board[i][SIZE - 1 - j] = value;",
  "    else if (dir === 'up') board[j][i] = value;",
  '    else board[SIZE - 1 - j][i] = value;',
  '  }));',
  '  return board;',
  '}',
  '',
  'function move(board: Board, dir: Dir): { board: Board; gained: number; moved: boolean } {',
  '  let gained = 0;',
  '  const rows = lines(board, dir).map((row) => {',
  '    const nums = row.filter(Boolean);',
  '    const out: number[] = [];',
  '    for (let i = 0; i < nums.length; i += 1) {',
  '      if (nums[i] === nums[i + 1]) {',
  '        out.push(nums[i] * 2);',
  '        gained += nums[i] * 2;',
  '        i += 1;',
  '      } else {',
  '        out.push(nums[i]);',
  '      }',
  '    }',
  '    while (out.length < SIZE) out.push(0);',
  '    return out;',
  '  });',
  '  const next = build(rows, dir);',
  '  const moved = JSON.stringify(next) !== JSON.stringify(board);',
  '  return { board: moved ? addTile(next) : next, gained, moved };',
  '}',
  '',
  'export default function App() {',
  '  const [state, setState] = useState(() => ({ board: initialBoard(), score: 0 }));',
  '  useEffect(() => {',
  '    const onKey = (event: KeyboardEvent) => {',
  '      const dirs: Record<string, Dir> = {',
  "        ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down',",
  '      };',
  '      const dir = dirs[event.key];',
  '      if (!dir) return;',
  '      event.preventDefault();',
  '      setState((prev) => {',
  '        const result = move(prev.board, dir);',
  '        return result.moved ? { board: result.board, score: prev.score + result.gained } : prev;',
  '      });',
  '    };',
  "    window.addEventListener('keydown', onKey);",
  "    return () => window.removeEventListener('keydown', onKey);",
  '  }, []);',
  '  const restart = () => setState({ board: initialBoard(), score: 0 });',
  '  return (',
  '    <main style={{ fontFamily: \'system-ui, sans-serif\', padding: 24 }}>',
  '      <header style={{ display: \'flex\', alignItems: \'center\', gap: 16, marginBottom: 12 }}>',
  '        <h1 style={{ margin: 0 }}>2048</h1>',
  '        <div>分数：<span data-testid="score">{state.score}</span></div>',
  '        <button data-testid="restart" onClick={restart}>重新开始</button>',
  '      </header>',
  '      <div data-testid="board" style={{ display: \'grid\', gridTemplateColumns: \'repeat(4, 72px)\', gap: 8 }}>',
  '        {state.board.flatMap((row, r) => row.map((value, c) => (',
  '          <div key={String(r) + \'-\' + c} data-testid="tile" data-value={value}',
  '            style={{ width: 72, height: 72, display: \'grid\', placeItems: \'center\',',
  "              background: value ? '#edc22e' : '#cdc1b4', borderRadius: 8, fontWeight: 700, fontSize: 20 }}>",
  "            {value || ''}",
  '          </div>',
  '        )))}',
  '      </div>',
  '    </main>',
  '  );',
  '}',
  '',
].join('\n');

async function requireBackend(request: APIRequestContext): Promise<BackendHealth> {
  if (!REAL_E2E_ENABLED) {
    test.skip(true, '设置 E2E_REAL_BACKEND=1 运行真实后端 Node / 预览 e2e');
    throw new Error('E2E_REAL_BACKEND 未启用');
  }
  const response = await request.get(`${BACKEND_URL}/api/health`).catch(() => null);
  if (!response || !response.ok()) {
    test.skip(true, `后端不可用：${BACKEND_URL}`);
    throw new Error('后端不可用');
  }
  const health = (await response.json()) as BackendHealth;
  if (health.sandbox_runtime === 'simulated' || health.sandbox_runtime === 'none') {
    test.skip(true, '后端未启用容器运行时，无法测试 Node 沙箱预览');
    throw new Error('容器运行时不可用');
  }
  return health;
}

async function waitForPreviewReady(page: Page, timeout = 180_000): Promise<void> {
  await page.getByRole('button', { name: '打开预览' }).click();
  const frame = page.getByTestId('preview-frame');
  try {
    await frame.waitFor({ state: 'visible', timeout });
  } catch (err) {
    const panelText = await page.getByTestId('preview-panel').innerText().catch(() => '');
    throw new Error(`预览未在 ${Math.round(timeout / 1000)} 秒内就绪：\n${panelText}\n${(err as Error).message}`, { cause: err });
  }
  await expect(page.getByTestId('preview-status')).toContainText('预览就绪');
}

test.describe('Node 沙箱与 React 应用预览（真实后端）', () => {
  test('固定 2048 产物：Node 镜像选择、Vite 构建与可交互预览', async ({ page, request }) => {
    test.setTimeout(240_000);
    await requireBackend(request);

    const projectRes = await request.post(`${BACKEND_URL}/api/projects`, {
      data: { name: 'E2E 2048 预览（fixture）' },
    });
    expect(projectRes.ok()).toBeTruthy();
    const projectId = ((await projectRes.json()) as { id: string }).id;

    let sessionId = '';
    try {
      const sessionRes = await request.post(`${BACKEND_URL}/api/sessions`, {
        data: { project_id: projectId, title: 'React 2048 fixture 预览' },
      });
      expect(sessionRes.ok()).toBeTruthy();
      sessionId = ((await sessionRes.json()) as { id: string }).id;

      // 首条用户消息含 React 关键词 → 会话容器使用 SANDBOX_IMAGE_NODE。
      const messageRes = await request.post(`${BACKEND_URL}/api/sessions/${sessionId}/messages`, {
        data: { role: 'user', content: PROMPT_2048 },
      });
      expect(messageRes.ok()).toBeTruthy();
      const fileRes = await request.post(`${BACKEND_URL}/api/sessions/${sessionId}/files`, {
        data: { name: 'App.tsx', path: 'src/App.tsx', content: FIXTURE_2048_APP },
      });
      expect(fileRes.ok()).toBeTruthy();

      await page.goto(`${BACKEND_URL}/sessions/${sessionId}`);
      await expect(page.getByRole('heading', { name: 'React 2048 fixture 预览' })).toBeVisible({
        timeout: 30_000,
      });

      await waitForPreviewReady(page);
      const frame = page.frameLocator('[data-testid="preview-frame"]');
      await expect(frame.getByRole('heading', { name: '2048' })).toBeVisible({ timeout: 30_000 });
      await expect(frame.getByTestId('tile')).toHaveCount(16);
      await expect(frame.locator('body')).toContainText('分数');
      const score = frame.getByTestId('score');
      await expect(score).toHaveText('0');

      // 点击预览区域聚焦 iframe 后连续按方向键，触发移动与相同数字合并，验证分数统计。
      await frame.locator('body').click({ position: { x: 5, y: 5 } });
      const keys = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
      let merged = false;
      for (let i = 0; i < 80 && !merged; i += 1) {
        await page.keyboard.press(keys[i % keys.length]);
        await page.waitForTimeout(60);
        merged = Number((await score.textContent()) ?? '0') > 0;
      }
      expect(merged, '方向键操作后应发生数字合并并累计分数').toBe(true);

      // 重新开始清零分数与棋盘。
      await frame.getByTestId('restart').click();
      await expect(score).toHaveText('0');
      const tilesAfterRestart = await frame
        .getByTestId('tile')
        .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-value'))));
      expect(tilesAfterRestart.filter((value) => value > 0).length).toBeGreaterThanOrEqual(2);
    } finally {
      if (sessionId) await request.delete(`${BACKEND_URL}/api/sessions/${sessionId}`).catch(() => {});
      await request.delete(`${BACKEND_URL}/api/projects/${projectId}`).catch(() => {});
    }
  });

  test('固定 2048 完整项目：多文件 Vite 工程构建与可交互预览', async ({ page, request }) => {
    test.setTimeout(240_000);
    await requireBackend(request);

    const projectRes = await request.post(`${BACKEND_URL}/api/projects`, {
      data: { name: 'E2E 2048 项目（fixture）' },
    });
    expect(projectRes.ok()).toBeTruthy();
    const projectId = ((await projectRes.json()) as { id: string }).id;

    let sessionId = '';
    try {
      const sessionRes = await request.post(`${BACKEND_URL}/api/sessions`, {
        data: { project_id: projectId, title: 'React 2048 多文件项目预览' },
      });
      expect(sessionRes.ok()).toBeTruthy();
      sessionId = ((await sessionRes.json()) as { id: string }).id;
      await request.post(`${BACKEND_URL}/api/sessions/${sessionId}/messages`, {
        data: { role: 'user', content: PROMPT_2048 },
      });
      const projectFiles: Array<{ name: string; path: string; content: string }> = [
        {
          name: 'package.json',
          path: 'package.json',
          content: JSON.stringify(
            {
              name: 'atoms-e2e-2048',
              private: true,
              version: '0.0.0',
              type: 'module',
              scripts: { build: 'vite build' },
              dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
              devDependencies: { '@vitejs/plugin-react': '^4.3.4', vite: '^5.4.11' },
            },
            null,
            2,
          ),
        },
        {
          name: 'index.html',
          path: 'index.html',
          content:
            '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><title>2048</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
        },
        {
          name: 'vite.config.ts',
          path: 'vite.config.ts',
          content:
            "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({ plugins: [react()], base: './', build: { outDir: 'dist', emptyOutDir: true } });\n",
        },
        {
          name: 'App.tsx',
          path: 'src/App.tsx',
          content: FIXTURE_2048_APP,
        },
        {
          name: 'main.tsx',
          path: 'src/main.tsx',
          content:
            "import React from 'react';\nimport ReactDOM from 'react-dom/client';\nimport App from './App';\nimport './index.css';\nReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);\n",
        },
        {
          name: 'index.css',
          path: 'src/index.css',
          content: "body { margin: 0; font-family: system-ui, sans-serif; }\n",
        },
      ];
      for (const file of projectFiles) {
        const res = await request.post(`${BACKEND_URL}/api/sessions/${sessionId}/files`, {
          data: file,
        });
        expect(res.ok()).toBeTruthy();
      }

      await page.goto(`${BACKEND_URL}/sessions/${sessionId}`);
      await expect(page.getByRole('heading', { name: 'React 2048 多文件项目预览' })).toBeVisible({
        timeout: 30_000,
      });
      await waitForPreviewReady(page);
      const frame = page.frameLocator('[data-testid="preview-frame"]');
      await expect(frame.getByRole('heading', { name: '2048' })).toBeVisible({ timeout: 30_000 });
      await expect(frame.getByTestId('tile')).toHaveCount(16);
      await frame.locator('body').click({ position: { x: 5, y: 5 } });
      const score = frame.getByTestId('score');
      let merged = false;
      const keys = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
      for (let i = 0; i < 80 && !merged; i += 1) {
        await page.keyboard.press(keys[i % keys.length]);
        await page.waitForTimeout(60);
        merged = Number((await score.textContent()) ?? '0') > 0;
      }
      expect(merged, '多文件项目预览应支持方向键合并与计分').toBe(true);
      await frame.getByTestId('restart').click();
      await expect(score).toHaveText('0');
    } finally {
      if (sessionId) await request.delete(`${BACKEND_URL}/api/sessions/${sessionId}`).catch(() => {});
      await request.delete(`${BACKEND_URL}/api/projects/${projectId}`).catch(() => {});
    }
  });

  test('真实模型：按提示词生成 React 2048 应用并交互预览', async ({ page, request }) => {
    test.setTimeout(900_000);
    const health = await requireBackend(request);
    if (health.llm_mode === 'mock') {
      test.skip(true, '后端未启用真实大模型（LLM_ENABLED=true），跳过真实模型用例');
    }

    await page.goto(`${BACKEND_URL}/`);
    const textarea = page.locator('#composer-home');
    await expect(textarea).toBeVisible({ timeout: 30_000 });
    await textarea.fill(PROMPT_2048);
    await page.getByRole('button', { name: '发送需求' }).click();
    await expect(page).toHaveURL(/\/sessions\/ses_[a-z0-9]+/, { timeout: 30_000 });
    const sessionId = /\/sessions\/(ses_[a-z0-9]+)/.exec(page.url())?.[1] ?? '';
    expect(sessionId).not.toBe('');

    try {
      // 真实模型模式下 AskUserQuestion 为按需触发（0..2 张多问题卡片），没有固定首张模板卡片：
      // 不等待任何预设卡片，在轮询完成状态的同时随时跳过当前可见的全部提问卡片，尽快结束首轮并验证预览产物。
      const header = page.locator('main section header').first();
      const doneBadge = header.getByText('已完成', { exact: true });
      const stopping = page.getByRole('button', { name: '停止本轮协作' });
      const deadline = Date.now() + 720_000;
      let completed = false;
      while (Date.now() < deadline) {
        // 真实模型的最终汇总文案不固定；以页头状态徽标「已完成」+ 停止按钮消失作为完成判据。
        if (
          (await doneBadge.isVisible().catch(() => false)) &&
          !(await stopping.first().isVisible().catch(() => false))
        ) {
          completed = true;
          break;
        }
        // 按需出现的提问卡片（多问题卡片同样提供「全部跳过」）：从后往前逐个跳过，直到当前没有可见的跳过按钮。
        const skips = page.getByRole('button', { name: '全部跳过' });
        const skipCount = await skips.count();
        for (let i = skipCount - 1; i >= 0; i -= 1) {
          const skip = skips.nth(i);
          if (await skip.isVisible().catch(() => false)) {
            await skip.click().catch(() => {});
          }
        }
        await page.waitForTimeout(1_000);
      }
      expect(completed, '真实模型协作应在超时前完成').toBe(true);
      await expect(doneBadge).toBeVisible({ timeout: 15_000 });

      await waitForPreviewReady(page, 240_000);
      const frame = page.frameLocator('[data-testid="preview-frame"]');
      const body = frame.locator('body');
      await expect(body).toContainText(/2048/, { timeout: 30_000 });
      await expect(body).toContainText(/(分数|得分|Score)/i);

      const restart = frame
        .getByRole('button', { name: /重新开始|新游戏|重新开局|重开|Restart|New Game/i })
        .first();
      await expect(restart).toBeVisible({ timeout: 15_000 });

      // 点击预览区域聚焦 iframe 后按方向键，棋盘或分数文本应发生变化。
      await body.click({ position: { x: 5, y: 5 } });
      const readText = async () => (await body.innerText()).replace(/\s+/g, ' ').trim();
      const keys = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
      let changed = false;
      let before = await readText();
      for (let i = 0; i < 24 && !changed; i += 1) {
        await page.keyboard.press(keys[i % keys.length]);
        await page.waitForTimeout(250);
        const after = await readText();
        if (after !== before) changed = true;
        else before = after;
      }
      expect(changed, '按方向键后预览中的棋盘或分数应发生变化').toBe(true);

      // 重新开始后应用仍可响应键盘操作。
      await restart.click();
      await page.waitForTimeout(300);
      await expect(body).toContainText(/2048/);
      await body.click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('ArrowLeft');
      await expect(body).not.toBeEmpty();
    } finally {
      if (sessionId) {
        await request.delete(`${BACKEND_URL}/api/sessions/${sessionId}`).catch(() => {});
      }
    }
  });
});


test.describe('应用预览隔离（真实后端静态预览）', () => {
  test('预览运行在 opaque origin：模块脚本可用、存储兜底生效且无法访问父页面', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000);
    await requireBackend(request);

    const projectRes = await request.post(`${BACKEND_URL}/api/projects`, {
      data: { name: 'E2E 预览隔离（fixture）' },
    });
    expect(projectRes.ok()).toBeTruthy();
    const projectId = ((await projectRes.json()) as { id: string }).id;
    let sessionId = '';
    try {
      const sessionRes = await request.post(`${BACKEND_URL}/api/sessions`, {
        data: { project_id: projectId, title: '预览隔离 fixture' },
      });
      expect(sessionRes.ok()).toBeTruthy();
      sessionId = ((await sessionRes.json()) as { id: string }).id;

      const html = [
        '<!doctype html><html><head><meta charset="utf-8"><title>preview isolation</title></head><body>',
        '<div id="module">pending</div><div id="storage">pending</div><div id="isolation">pending</div>',
        '<script>',
        '(function(){',
        "  var s = document.getElementById('storage');",
        "  try { localStorage.setItem('atoms_probe','v'); s.textContent = 'shim:' + localStorage.getItem('atoms_probe'); }",
        "  catch (e) { s.textContent = 'storage-error'; }",
        "  var i = document.getElementById('isolation');",
        "  try { var p = window.parent.localStorage.getItem('atoms.multiagent.v1'); i.textContent = p ? 'leak' : 'no-leak'; }",
        "  catch (e) { i.textContent = 'blocked'; }",
        '})();',
        '</script>',
        '<script type="module" src="./mod.js"></script>',
        '</body></html>',
      ].join('\n');
      for (const [path, content] of [
        ['web/index.html', html],
        ['web/mod.js', "document.getElementById('module').textContent = 'module:' + window.origin;"],
      ] as const) {
        const name = path.split('/').pop() as string;
        const fileRes = await request.post(`${BACKEND_URL}/api/sessions/${sessionId}/files`, {
          data: { name, path, content },
        });
        expect(fileRes.ok()).toBeTruthy();
      }

      await page.goto(`${BACKEND_URL}/sessions/${sessionId}`);
      await expect(page.getByRole('heading', { name: '预览隔离 fixture' })).toBeVisible({
        timeout: 30_000,
      });
      await waitForPreviewReady(page);
      const frame = page.frameLocator('[data-testid="preview-frame"]');
      await expect(frame.locator('#module')).toHaveText('module:null', { timeout: 20_000 });
      await expect(frame.locator('#storage')).toHaveText('shim:v');
      await expect(frame.locator('#isolation')).toHaveText('blocked');

      // 预览内的写入不会落到主应用 localStorage（opaque origin 与父页面存储隔离）。
      const parentProbe = await page.evaluate(() => window.localStorage.getItem('atoms_probe'));
      expect(parentProbe).toBeNull();
    } finally {
      if (sessionId) await request.delete(`${BACKEND_URL}/api/sessions/${sessionId}`).catch(() => {});
      await request.delete(`${BACKEND_URL}/api/projects/${projectId}`).catch(() => {});
    }
  });
});
