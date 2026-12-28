import { statSync } from 'node:fs'

// Only the display path changed in 0.4. Neither path nor title identifies a workspace.
export function workspacePath(registry, ws, warn) {
  try {
    if (ws.defaultEnvironmentId) {
      const path = registry.environments?.mainDirectory?.(ws.defaultEnvironmentId)
      if (typeof path === 'string' && path.trim()) return path
      warn?.('主目录不可用')
    }
    return typeof ws.path === 'string' ? ws.path : ''
  } catch (err) {
    warn?.(String(err.message || err))
    return ''
  }
}

export function normalizeSessionId(id) {
  return String(id ?? '').replace(/^session-/, '')
}

// Snapshot the potentially expensive getter once. Never resolve conflicting ownership
// by iteration order. Keep the original id for sidecars and API responses.
export function workspaceMembers(workspaces, warn) {
  const members = new Map()
  for (const ws of workspaces) {
    const workspaceId = String(ws?.id ?? '')
    if (!workspaceId) continue
    try {
      const ids = ws.sessionIds
      if (!Array.isArray(ids)) continue
      for (const raw of ids) {
        const norm = normalizeSessionId(raw)
        if (!norm) continue
        if (!members.has(norm)) members.set(norm, { id: String(raw), norm, workspaceId })
        else if (members.get(norm)?.workspaceId !== workspaceId) {
          members.set(norm, null)
          warn?.('会话归属冲突：' + norm)
        }
      }
    } catch (err) {
      warn?.(workspaceId + '：' + String(err.message || err))
    }
  }
  return [...members.values()].filter(Boolean)
}

export function workspaceIndex(workspaces) {
  return new Map(workspaceMembers(workspaces).map(s => [s.norm, s.workspaceId]))
}

export function storedId(item) {
  const id = item?.header?.id ?? item?.id
  if (typeof id !== 'string' || !id.trim()) throw new Error('持久化记录缺少会话 ID')
  const norm = normalizeSessionId(id)
  if (!norm) throw new Error('无法识别会话 ID')
  return norm
}

// Match the host's live and cold session list projections. Opaque revisions
// and the mtime of a shared SQLite database are never activity timestamps.
export async function workspaceActivity(ctx, members) {
  const byWorkspace = new Map()
  const bySession = new Map()
  const result = { byWorkspace, bySession, scanned: true, reason: null }
  if (!members.length) return result
  const warn = err => { result.reason ??= String(err?.message || err) }
  try {
    const sessions = ctx.get('sessions')
    const projections = ctx.get('sessionProjections')
    const query = ctx.get('sessionQuery')
    const persistence = ctx.get('sessionPersistence')
    const snapshots = await persistence?.list()
    if (!Array.isArray(snapshots)) throw new Error('sessionPersistence.list 不可用')
    const stored = new Map()
    for (const item of snapshots) {
      try { stored.set(storedId(item), item) } catch (err) { warn(err) }
    }
    for (const { norm, id, workspaceId: owner } of members) {
      const item = stored.get(norm)
      let ms = null
      let blank
      let file
      try {
        const live = sessions?.get?.(id) ?? (id !== norm ? sessions?.get?.(norm) : undefined)
        const header = live?.header ?? item?.header
        const metadata = live
          ? query?.getListMetadata?.(live)
          : header?.id && projections?.getProjectionsFromCache?.(header, ['sessionListMetadata'])?.values?.sessionListMetadata
        if (metadata) {
          blank = metadata.blank
          const times = [metadata.lastPromptAt, header?.createdAt].filter(Number.isFinite)
          if (times.length) ms = Math.max(...times)
        }
      } catch (err) { warn(err) }
      // Older hosts or a cold cache miss. Trust only the file selected by
      // persistence for this exact session, regardless of its workspace path.
      if (ms === null && item?.location?.kind === 'jsonl' && item.location.path) {
        try {
          const stat = statSync(item.location.path)
          if (stat.isFile() && Number.isFinite(stat.mtimeMs)) {
            file = item.location.path
            ms = stat.mtimeMs
          }
        } catch (err) { warn(err) }
      }
      bySession.set(norm, { ms, file, blank })
      if (ms !== null && (!byWorkspace.has(owner) || ms > byWorkspace.get(owner))) byWorkspace.set(owner, ms)
    }
  } catch (err) { warn(err) }
  result.scanned = !result.reason && byWorkspace.size > 0
  return result
}
