import { active } from "./topic-records.ts";
import {
  named,
  positive,
  type Address,
  type Book,
  type Reservation,
} from "./private-topic-book.ts";
import type { TopicInput } from "./topic-request.ts";

// A create response is evidence only in the trusted process that received it.
// A copy of the JSON, an "existing" result or a model-selected ID is not a
// capability. Bind it to the same ephemeral issuer; never reconstruct it.
type Issued = Reservation & Address & { thread: number; issuer: object };
const issued = new WeakMap<object, Issued>();
export function createdReceipt<T extends object>(
  result: T,
  address: Address,
  job: Reservation,
  thread: number,
  issuer: object,
) {
  issued.set(result, { ...address, ...job, thread, issuer });
  return result;
}

export type OriginalForward = {
  readonly message: number;
  readonly thread: number;
  readonly current: (book: Book) => boolean;
};

// Internal continuation only. The caller must authenticate the owner and
// authorize this specific route; this module never manufactures a principal.
export function takeCreation(
  result: unknown,
  issuer: object,
  address: Address,
  original: { id: number; date: number; fingerprint: string; update: number },
  current: (book: Book) => boolean,
): OriginalForward | undefined {
  if (!result || typeof result !== "object") return;
  const receipt = issued.get(result);
  issued.delete(result);
  if (
    !receipt ||
    receipt.issuer !== issuer ||
    receipt.botId !== address.botId ||
    receipt.chatId !== address.chatId ||
    receipt.request !== original.id ||
    !positive(original.id) ||
    !positive(original.date) ||
    !named(receipt.thread)
  )
    return;
  const { thread, project, name } = receipt;
  const { id, date, update, fingerprint } = original;
  return {
    message: id,
    thread,
    current(book) {
      const row = book.labels?.[thread];
      const route = book.generalRoutes?.[id];
      const post = book.posts?.[id];
      return (
        !!route &&
        route.fingerprint === fingerprint &&
        route.update === update &&
        route.claimed === true &&
        !route.admitted &&
        route.thread === undefined &&
        book.messages[id] === null &&
        post?.kind === "text" &&
        post.author === "owner" &&
        post.at === date &&
        !post.album &&
        active(book, thread) &&
        row?.createdBy === id &&
        row.name === name &&
        row.project === project &&
        row.projectEvent === id &&
        !book.legacy?.some((entry) => entry.id === thread) &&
        book.deletion?.id !== thread &&
        current(book)
      );
    },
  };
}

export function matchesOriginal(
  book: Book,
  proof: OriginalForward,
  input: TopicInput,
) {
  return (
    input.action === "forward" &&
    input.id === proof.thread &&
    input.messages?.length === 1 &&
    input.messages[0] === proof.message &&
    input.album === undefined &&
    proof.current(book)
  );
}
