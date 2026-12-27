import type {
  Clarification,
  EngineEvent,
  FileArtifact,
  ProcessStep,
  QuestionAnswer,
  Task,
} from '../types';

/** State of an interrupted run, used to continue from the step it stopped at. */
export interface DemoResumeState {
  runId: string;
  steps: ProcessStep[];
  tasks: Task[];
  files: FileArtifact[];
}

export interface DemoRunOptions {
  sessionId: string;
  prompt: string;
  /** Message / task sequence offsets so follow-up rounds continue numbering. */
  existingMessageCount: number;
  existingTaskCount?: number;
  /** Present when the user continues an interrupted run. */
  resume?: DemoResumeState;
  /** Resolves when the user answers (or skips) the lead's question card. */
  waitForAnswer?: (question: Clarification) => Promise<QuestionAnswer>;
  emit: (event: EngineEvent) => void;
  signal: { cancelled: boolean };
}
