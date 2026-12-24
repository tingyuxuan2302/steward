/**
 * 派任务的幂等键：同一份草稿（内容一样）重发带同一个键，agentd 认出来就还原来那条，不会建出两条一样的任务。
 * 卡顿时请求其实建成了、客户端却当失败留着草稿，你再点一次发送就是这种情况。
 * 草稿改过再发算新的一份，换新键；发成功后 reset，之后同样的话再发也是新任务。
 */
export function createSubmitKey() {
  let last: { content: string; id: string } | null = null;
  return {
    /** content：决定「是不是同一份草稿」的全部内容（prompt、去哪个 worktree 等） */
    for(content: string): string {
      if (last?.content !== content)
        last = { content, id: crypto.randomUUID() };
      return last.id;
    },
    reset() {
      last = null;
    },
  };
}
