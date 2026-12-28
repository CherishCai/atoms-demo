import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface CreateProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  onNameChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
  onCreate: () => void;
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  onCreate,
}: CreateProjectDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-2xl border-line bg-surface">
        <DialogHeader className="text-left">
          <DialogTitle className="text-[18px] font-bold text-ink">新建项目</DialogTitle>
          <DialogDescription className="text-[13.5px] leading-relaxed text-ink-muted">
            给项目起一个名字，并简单描述目标，方便后续按项目查找会话。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label htmlFor="project-name" className="mb-1.5 block text-[12.5px] font-semibold text-ink">
              项目名称
            </label>
            <Input
              id="project-name"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="例如：AI 多智能体工程"
              maxLength={40}
              className="h-10 rounded-xl border-line bg-canvas text-[14px] focus-visible:ring-brand"
              onKeyDown={(e) => {
                // 中文输入法选词时按 Enter 只确认候选词，不应提交创建表单。
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                onCreate();
              }}
            />
          </div>
          <div>
            <label htmlFor="project-desc" className="mb-1.5 block text-[12.5px] font-semibold text-ink">
              项目说明（可选）
            </label>
            <Textarea
              id="project-desc"
              value={description}
              onChange={(e) => onDescriptionChange(e.target.value)}
              placeholder="这个项目要达成什么目标？"
              rows={3}
              maxLength={160}
              className="resize-none rounded-xl border-line bg-canvas text-[14px] focus-visible:ring-brand"
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="h-9 rounded-full border-line !bg-transparent text-ink hover:!bg-secondary"
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={onCreate}
            className="h-9 rounded-full bg-ink px-5 text-[13px] font-semibold text-white hover:bg-brand"
          >
            创建项目
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface DeleteProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function DeleteProjectDialog({ open, onOpenChange, onConfirm }: DeleteProjectDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm rounded-2xl border-line bg-surface">
        <DialogHeader className="text-left">
          <DialogTitle className="text-[17px] font-bold text-ink">删除项目？</DialogTitle>
          <DialogDescription className="text-[13.5px] leading-relaxed text-ink-muted">
            项目下的会话、消息、任务与文件会一并删除，且无法恢复。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="h-9 rounded-full border-line !bg-transparent text-ink hover:!bg-secondary"
          >
            保留项目
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            className="h-9 rounded-full bg-destructive px-5 text-[13px] font-semibold text-white hover:bg-destructive/90"
          >
            确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface DeleteSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  onConfirm: () => void;
}

export function DeleteSessionDialog({ open, onOpenChange, title, onConfirm }: DeleteSessionDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
    >
      <DialogContent className="max-w-sm rounded-2xl border-line bg-surface">
        <DialogHeader className="text-left">
          <DialogTitle className="text-[17px] font-bold text-ink">删除会话？</DialogTitle>
          <DialogDescription className="text-[13.5px] leading-relaxed text-ink-muted">
            「{title}」下的消息、任务、产出文件与运行记录会一并删除，且无法恢复。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="h-9 rounded-full border-line !bg-transparent text-ink hover:!bg-secondary"
          >
            保留会话
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            className="h-9 rounded-full bg-destructive px-5 text-[13px] font-semibold text-white hover:bg-destructive/90"
          >
            确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
