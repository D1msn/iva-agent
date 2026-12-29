import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../packages/guards/index.ts";
import { dataDir } from "./data-dir.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import {
  describe,
  key,
  label,
  positive,
  safeLabel,
  type Book,
  type Bot,
} from "./private-topic-book.ts";
import {
  active,
  recentPosts,
  safeLine,
  topicProfile,
} from "./topic-records.ts";
import type { TopicInput } from "./topic-request.ts";
import { conflict, type Receiver } from "./topic-api.ts";

function entry(book: Book, bot: Bot, id: number) {
  const info = describe(book, bot, id);
  const row = book.labels?.[id];
  const posts = recentPosts(book, id);
  return {
    ...info,
    ...row?.profile,
    state: active(book, id)
      ? "active"
      : info.archived
        ? "archived"
        : row?.closed
          ? "closed"
          : "uncertain",
    activity: posts.find((p) => p.at)?.at ?? null,
    known: posts.length,
  };
}
export function catalogue(book: Book, bot: Bot, input: TopicInput) {
  const { query = "", project = "", archive = false, page = 1 } = input;
  const rows = book.topics
    .filter((id) => !book.removed?.[id])
    .map((id) => entry(book, bot, id))
    .filter(
      (t) =>
        t.archived === archive &&
        (!project || key(t.project ?? "") === key(project)) &&
        (!query ||
          key(
            [
              t.name,
              t.project,
              t.id,
              t.description,
              t.status,
              ...(t.documents ?? []),
              ...(t.tasks ?? []),
            ].join(" "),
          ).includes(key(query))),
    )
    .sort(
      (a, b) =>
        key(a.project ?? "").localeCompare(key(b.project ?? "")) ||
        (b.activity ?? 0) - (a.activity ?? 0) ||
        a.id - b.id,
    );
  const size = 5;
  const groups = new Map<string, typeof rows>();
  for (const row of rows.slice((page - 1) * size, page * size)) {
    const name = key(row.project ?? "");
    const group = groups.get(name) ?? [];
    group.push(row);
    groups.set(name, group);
  }
  return {
    ok: true,
    untrusted: true,
    total: rows.length,
    next: rows.length > size * page ? page + 1 : null,
    groups: [...groups.values()].map((topics) => ({
      project: topics[0].project,
      topics,
    })),
  };
}
export function setProfile(
  book: Book,
  r: Receiver,
  input: TopicInput,
  replay: boolean,
) {
  const id = input.id!;
  if (!active(book, id)) return conflict;
  const row = label(book, id);
  if (
    Math.max(
      row.profileEvent ?? 0,
      row.event ?? 0,
      row.projectEvent ?? 0,
      row.archiveEvent ?? 0,
    ) > r.revision ||
    (replay && row.profileEvent !== r.revision)
  )
    return conflict;
  const patch = { ...row.profile, ...input.profile };
  if (!input.replaceLinks) {
    if (input.profile?.tasks)
      patch.tasks = [
        ...new Set([...(row.profile?.tasks ?? []), ...input.profile.tasks]),
      ];
    if (input.profile?.documents)
      patch.documents = [
        ...new Set([
          ...(row.profile?.documents ?? []),
          ...input.profile.documents,
        ]),
      ];
  }
  if (!topicProfile.safeParse(patch).success) return conflict;
  row.profile = patch;
  row.profileEvent = r.revision;
  return { ok: true, topic: entry(book, r.bot, id) };
}
// Only explicit links on the target or exact project siblings. Resolve refs,
// never read full documents, previous conversations, task notes or other projects.
export async function materials(book: Book, r: Receiver, id: number) {
  if (!active(book, id)) return conflict;
  const project = safeLabel(book.labels?.[id]?.project);
  const scope = book.topics.filter(
    (n) =>
      active(book, n) &&
      (n === id ||
        (!!project && key(book.labels?.[n]?.project ?? "") === key(project))),
  );
  const links = [id, ...scope.filter((n) => n !== id)].map(
    (n) => book.labels?.[n]?.profile,
  );
  const allTasks = [...new Set(links.flatMap((p) => p?.tasks ?? []))];
  const allDocs = [...new Set(links.flatMap((p) => p?.documents ?? []))];
  const taskIds = new Set(allTasks.slice(0, 20));
  const documents = new Set(allDocs.slice(0, 12));
  const truncated = allTasks.length > 20 || allDocs.length > 12;
  const tasks: { id: number; text: string; done: boolean }[] = [];
  if (taskIds.size) {
    const file = join(dataDir(), "tasks.json");
    try {
      if (
        (await realpath(file)) === file &&
        (await stat(file)).size <= 4194304
      ) {
        const rows: unknown = JSON.parse(await readFile(file, "utf8"));
        if (Array.isArray(rows))
          for (const item of rows) {
            if (
              !isRecord(item) ||
              !positive(item.id) ||
              !taskIds.has(item.id) ||
              item.removedAt ||
              typeof item.text !== "string" ||
              typeof item.done !== "boolean" ||
              item.text.length > 200 ||
              /[\p{C}<>`]|:\/\//u.test(item.text) ||
              !safeLine(item.text)
            )
              continue;
            tasks.push({ id: item.id, text: item.text, done: item.done });
            taskIds.delete(item.id);
          }
      }
    } catch {
      /* unresolved references stay explicit */
    }
  }
  const refs: string[] = [];
  const slug =
    project &&
    key(project)
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
      .replace(/^-|-$/gu, "");
  if (slug) documents.add(`cards/projects/${slug}.md`);
  for (const doc of documents) {
    const full = join(resolveVaultToolRoot(), doc);
    try {
      if ((await realpath(full)) !== full) continue;
      const info = await stat(full);
      if (info.isFile() && info.nlink === 1) refs.push(doc);
    } catch {
      /* no guessed links */
    }
  }
  return {
    ok: true,
    untrusted: true,
    topicId: id,
    project: project ?? null,
    tasks,
    truncated,
    unresolvedTasks: [...taskIds],
    documents: refs,
  };
}
