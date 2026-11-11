import { DurableObject } from "cloudflare:workers";

type Question = {
  id: string;
  conversationId: string;
  text: string;
  askedAt: number;
} & ({ status: "waiting"; answer: null } | { status: "answered"; answer: string });

type RoomState = { openedAt: number; closedAt?: number; questions: Question[] };

const ACTIVE_MS = 10 * 60 * 1000;

export type HangUpResult = { status: "closed" } | { status: "others-connected"; otherCallers: number };

export type Delivered = { closed: true } | {
  id: string;
  conversationId: string;
  text: string;
  history: { question: string; answer: string }[];
};

export type AnswerResult =
  | { status: "answered"; answer: string; conversationId: string }
  | { status: "pending" }
  | { status: "closed" };

const newId = () => crypto.randomUUID().slice(0, 8);

export class Room extends DurableObject {
  #state: RoomState | null | undefined;
  #waiters = new Set<() => void>();

  async #load() {
    if (this.#state === undefined) this.#state = (await this.ctx.storage.get<RoomState>("state")) ?? null;
    return this.#state;
  }

  async #save(state: RoomState) {
    this.#state = state;
    await this.ctx.storage.put("state", state);
    for (const wake of this.#waiters) wake();
  }

  async #opened() {
    const state = await this.#load();
    if (!state) throw new Error("No expert is listening on that code. Check the code, or ask the expert to call listen without a code to open a new one.");
    return state;
  }

  async #live() {
    const state = await this.#opened();
    if (state.closedAt) throw new Error("This line was hung up. Ask the expert session to open a new room if you need it again.");
    return state;
  }

  #waitFor<T>(check: () => T | null, waitMs: number): Promise<T | null> {
    return new Promise((resolve) => {
      const done = (value: T | null) => {
        clearTimeout(timer);
        this.#waiters.delete(wake);
        resolve(value);
      };
      const wake = () => {
        const value = check();
        if (value !== null) done(value);
      };
      const timer = setTimeout(() => done(null), waitMs);
      this.#waiters.add(wake);
      wake();
    });
  }

  async open() {
    if (!(await this.#load())) await this.#save({ openedAt: Date.now(), questions: [] });
  }

  async ask(text: string, conversationId: string | undefined) {
    const state = await this.#live();
    if (conversationId && !state.questions.some((q) => q.conversationId === conversationId)) {
      throw new Error(`Unknown conversation_id ${conversationId}.`);
    }
    const question: Question = { id: newId(), conversationId: conversationId ?? newId(), text, askedAt: Date.now(), status: "waiting", answer: null };
    await this.#save({ ...state, questions: [...state.questions, question] });
    return question.id;
  }

  async next(waitMs: number): Promise<Delivered | null> {
    await this.#opened();
    return this.#waitFor((): Delivered | null => {
      if (this.#state!.closedAt) return { closed: true };
      const questions = this.#state!.questions;
      const q = questions.find((x) => x.status === "waiting");
      if (!q) return null;
      const history = questions
        .filter((x) => x.conversationId === q.conversationId && x.status === "answered")
        .map((x) => ({ question: x.text, answer: x.answer! }));
      return { id: q.id, conversationId: q.conversationId, text: q.text, history };
    }, waitMs);
  }

  async answer(questionId: string, answer: string) {
    const state = await this.#live();
    const q = state.questions.find((x) => x.id === questionId);
    if (!q) throw new Error(`Unknown question_id ${questionId}.`);
    if (q.status === "answered") throw new Error(`Question ${questionId} is already answered.`);
    const questions = state.questions.map((x): Question => (x.id === questionId ? { ...x, status: "answered", answer } : x));
    await this.#save({ ...state, questions });
  }

  async awaitAnswer(questionId: string, waitMs: number): Promise<AnswerResult> {
    const state = await this.#opened();
    if (!state.questions.some((x) => x.id === questionId)) throw new Error(`Unknown question_id ${questionId}.`);
    const result = await this.#waitFor((): AnswerResult | null => {
      const q = this.#state!.questions.find((x) => x.id === questionId)!;
      if (q.status === "answered") return { status: "answered", answer: q.answer, conversationId: q.conversationId };
      return this.#state!.closedAt ? { status: "closed" } : null;
    }, waitMs);
    return result ?? { status: "pending" };
  }

  async hangUp(conversationId: string | undefined, force: boolean): Promise<HangUpResult> {
    const state = await this.#opened();
    if (state.closedAt) return { status: "closed" };
    const since = Date.now() - ACTIVE_MS;
    const others = new Set(
      state.questions
        .filter((q) => q.conversationId !== conversationId && (q.status === "waiting" || q.askedAt > since))
        .map((q) => q.conversationId),
    );
    if (others.size > 0 && !force) return { status: "others-connected", otherCallers: others.size };
    await this.#save({ ...state, closedAt: Date.now() });
    return { status: "closed" };
  }
}
