import { useState, type FormEvent } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { loginWithPassword } from '@/lib/auth';

export interface LoginPageProps {
  onSuccess: (username: string) => void;
}

export default function LoginPage({ onSuccess }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const trimmed = username.trim();
    if (!trimmed || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await loginWithPassword(trimmed, password);
      setPassword('');
      onSuccess(result.username);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '登录失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10 text-ink">
      <main className="w-full max-w-[400px]">
        <div className="mb-6 flex items-center justify-center gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-ink text-white">
            <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden>
              <path
                d="M12 3l7 4v10l-7 4-7-4V7l7-4z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="12" r="2.4" fill="currentColor" />
            </svg>
          </span>
          <span className="text-[21px] font-extrabold tracking-tight text-ink">Atoms</span>
        </div>

        <section
          className="rounded-2xl border border-line bg-surface p-6 shadow-sm"
          aria-labelledby="login-heading"
        >
          <div className="flex items-center gap-2">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand"
              aria-hidden
            >
              <LockKeyhole className="h-4 w-4" />
            </span>
            <div>
              <h1 id="login-heading" className="text-[17px] font-bold text-ink">
                管理员登录
              </h1>
              <p className="text-[12.5px] text-ink-muted">登录后访问 Atoms 多智能体工作台</p>
            </div>
          </div>

          <form className="mt-5 space-y-4" onSubmit={handleSubmit} noValidate>
            <div>
              <Label htmlFor="login-username" className="text-[13px] font-semibold text-ink">
                用户名
              </Label>
              <Input
                id="login-username"
                name="username"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                value={username}
                onChange={(event) => {
                  setUsername(event.target.value);
                  if (error) setError(null);
                }}
                disabled={submitting}
                aria-invalid={error ? true : undefined}
                className="mt-1.5 h-10 rounded-xl border-line bg-canvas text-[13.5px]"
              />
            </div>
            <div>
              <Label htmlFor="login-password" className="text-[13px] font-semibold text-ink">
                密码
              </Label>
              <Input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                spellCheck={false}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (error) setError(null);
                }}
                disabled={submitting}
                aria-invalid={error ? true : undefined}
                className="mt-1.5 h-10 rounded-xl border-line bg-canvas text-[13.5px]"
              />
            </div>

            {error && (
              <p
                role="alert"
                data-testid="login-error"
                className="rounded-xl border border-run/30 bg-run/[0.06] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink"
              >
                {error}
              </p>
            )}

            <Button
              type="submit"
              disabled={submitting}
              className="h-10 w-full rounded-xl bg-ink text-[13.5px] font-semibold text-white hover:bg-brand"
            >
              {submitting ? '登录中…' : '登录'}
            </Button>
          </form>

          <p className="mt-4 flex items-start gap-1.5 text-[12px] leading-relaxed text-ink-muted">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              账号密码由服务端环境变量 <code className="font-mono-num text-ink">ADMIN_USERNAME</code> /{' '}
              <code className="font-mono-num text-ink">ADMIN_PASSWORD</code> 配置；登录态保存在
              HttpOnly Cookie 中，不会写入浏览器本地存储。
            </span>
          </p>
        </section>
      </main>
    </div>
  );
}
