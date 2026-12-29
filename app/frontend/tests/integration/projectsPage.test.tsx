import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import ProjectsPage from '@/pages/ProjectsPage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';

function renderProjects() {
  render(
    <MemoryRouter initialEntries={['/projects']}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <Routes>
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/sessions/:sessionId" element={<div data-testid="session-route" />} />
          </Routes>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
  // 侧栏「最近」也会展示同名会话，断言统一限定在主内容区。
  return within(screen.getByRole('main'));
}

describe('ProjectsPage session management', () => {
  it('filters sessions by title or id and clears the search', () => {
    const main = renderProjects();
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();

    const search = main.getByLabelText('搜索会话');
    fireEvent.change(search, { target: { value: '不会匹配的关键词' } });
    expect(main.getByText('没有匹配的会话')).toBeInTheDocument();
    expect(main.queryByText('多智能体协作初版方案')).not.toBeInTheDocument();

    // Case-insensitive search by session id.
    fireEvent.change(search, { target: { value: 'SES_DEMO' } });
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '不存在的' } });
    fireEvent.click(main.getByText('清除搜索'));
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();
  });

  it('renames a session inline with Enter and cancels with Esc', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '重命名会话 多智能体协作初版方案' }));

    const input = main.getByLabelText('重命名会话 多智能体协作初版方案') as HTMLInputElement;
    expect(input.value).toBe('多智能体协作初版方案');

    // Esc cancels without changing the title.
    fireEvent.change(input, { target: { value: '不会保存的标题' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();
    expect(main.queryByText('不会保存的标题')).not.toBeInTheDocument();

    // Enter saves the new title.
    fireEvent.click(main.getByRole('button', { name: '重命名会话 多智能体协作初版方案' }));
    const again = main.getByLabelText('重命名会话 多智能体协作初版方案') as HTMLInputElement;
    fireEvent.change(again, { target: { value: '新的会话标题' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(main.getByText('新的会话标题')).toBeInTheDocument();
    expect(main.queryByText('多智能体协作初版方案')).not.toBeInTheDocument();
  });

  it('keeps the old title when the rename input is blank', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '重命名会话 多智能体协作初版方案' }));
    const input = main.getByLabelText('重命名会话 多智能体协作初版方案');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();
  });

  it('does not commit a rename on Enter while the IME is composing', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '重命名会话 多智能体协作初版方案' }));
    const input = main.getByLabelText('重命名会话 多智能体协作初版方案') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '输入法选词中的标题' } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

    // 组合期间 Enter 只上屏候选词，不提交也不关闭输入框（aria-label 仍指向旧标题）。
    expect(main.getByLabelText('重命名会话 多智能体协作初版方案')).toBeInTheDocument();
    expect(input).toHaveValue('输入法选词中的标题');
    expect(main.queryByText('输入法选词中的标题')).not.toBeInTheDocument();

    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(main.getByText('输入法选词中的标题')).toBeInTheDocument();
  });

  it('does not create a project on Enter while the IME is composing', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '新建项目' }));
    const nameInput = screen.getByLabelText('项目名称') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '输入法项目' } });
    fireEvent.compositionStart(nameInput);
    fireEvent.keyDown(nameInput, { key: 'Enter', isComposing: true });

    expect(screen.getByRole('heading', { name: '新建项目' })).toBeInTheDocument();
    expect(main.queryByRole('heading', { name: '输入法项目' })).not.toBeInTheDocument();

    fireEvent.compositionEnd(nameInput);
    fireEvent.keyDown(nameInput, { key: 'Enter' });
    expect(main.getByRole('heading', { name: '输入法项目' })).toBeInTheDocument();
  });

  it('asks for confirmation before deleting a session', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '删除会话 多智能体协作初版方案' }));

    // 弹窗通过 portal 渲染在 main 之外，使用全局查询。
    expect(screen.getByRole('heading', { name: '删除会话？' })).toBeInTheDocument();
    expect(screen.getByText(/下的消息、任务、产出文件与运行记录会一并删除/)).toBeInTheDocument();

    // Cancel keeps the session.
    fireEvent.click(screen.getByRole('button', { name: '保留会话' }));
    expect(main.getByText('多智能体协作初版方案')).toBeInTheDocument();

    // Confirm removes the session and shows the empty state.
    fireEvent.click(main.getByRole('button', { name: '删除会话 多智能体协作初版方案' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    expect(main.queryByText('多智能体协作初版方案')).not.toBeInTheDocument();
    expect(main.getByText('这个项目还没有会话')).toBeInTheDocument();
  });

  it('creates a project with instructions and shows the instructions summary', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '新建项目' }));
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '规范项目' } });
    fireEvent.change(screen.getByLabelText('项目说明（可选）'), {
      target: { value: '带规范的项目说明' },
    });
    fireEvent.change(screen.getByLabelText('项目规范（可选）'), {
      target: { value: '所有代码改动需通过单元测试与 lint。' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建项目' }));

    expect(main.getByRole('heading', { name: '规范项目' })).toBeInTheDocument();
    const summary = main.getByTestId('project-instructions');
    expect(summary).toHaveTextContent('所有代码改动需通过单元测试与 lint。');

    // 新建弹窗再次打开时规范输入已清空。
    fireEvent.click(main.getByRole('button', { name: '新建项目' }));
    expect(screen.getByLabelText('项目规范（可选）')).toHaveValue('');
  });

  it('edits project name, description and instructions and updates the summary', () => {
    const main = renderProjects();
    fireEvent.click(main.getByRole('button', { name: '编辑项目说明与规范' }));
    expect(screen.getByRole('heading', { name: '编辑项目' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '改名后的项目' } });
    fireEvent.change(screen.getByLabelText('项目说明（可选）'), { target: { value: '新的说明' } });
    fireEvent.change(screen.getByLabelText('项目规范（可选）'), {
      target: { value: '新的项目规范：交付前必须评审。' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    expect(main.getByRole('heading', { name: '改名后的项目' })).toBeInTheDocument();
    expect(main.getAllByText('新的说明').length).toBeGreaterThan(0);
    expect(main.getByTestId('project-instructions')).toHaveTextContent(
      '新的项目规范：交付前必须评审。',
    );

    // 取消编辑不修改项目信息。
    fireEvent.click(main.getByRole('button', { name: '编辑项目说明与规范' }));
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '不会保存的名称' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(main.getByRole('heading', { name: '改名后的项目' })).toBeInTheDocument();
    expect(main.queryByRole('heading', { name: '不会保存的名称' })).not.toBeInTheDocument();
  });
});
