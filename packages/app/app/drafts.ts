import { signal } from "nsh";

/**
 * 起草中的「新对话」，按 worktree 路径记在模块里：切到别的页签、别的任务再回来，草稿页签和已经敲的字都还在；
 * 只有 ✕、取消、发出去才收掉。
 */
export const draftPaths = signal<ReadonlySet<string>>(new Set());
/** 草稿里已经敲的字：只在打开输入框时读一次，不需要响应式 */
const draftText = new Map<string, string>();
/** 草稿里选的模型；没选过的不记，按默认模型跑 */
const draftModel = new Map<string, string>();

export const openDraft = (path: string) => {
  if (!draftPaths().has(path)) draftPaths.update((s) => new Set(s).add(path));
};

export const closeDraft = (path: string) => {
  draftText.delete(path);
  draftModel.delete(path);
  if (!draftPaths().has(path)) return;
  const next = new Set(draftPaths());
  next.delete(path);
  draftPaths.set(next);
};

export const draftTextOf = (path: string) => draftText.get(path) ?? "";
export const saveDraftText = (path: string, text: string) => {
  if (text) draftText.set(path, text);
  else draftText.delete(path);
};

export const draftModelOf = (path: string) => draftModel.get(path) ?? null;
export const saveDraftModel = (path: string, model: string) => {
  draftModel.set(path, model);
};
