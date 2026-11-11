import { DurableObject } from "cloudflare:workers";

type Question = {
  id: string;
  conversationId: string;
  text: string;
  askedAt: number;
} & ({ status: "waiting"; answer: null } | { status: "answered"; answer: string });

type Meta = { openedAt: number; closedAt?: number };

type Loaded = { meta: Meta | null; questions: Map<string, Question> };

const ACTIVE_MS = 10 * 60 * 1000;
const HISTORY_TURNS = 5;

export type HangUpResult = { status: "closed" } | { status: "others-connected"; otherCallers: number };

export type Delivered =
  | { closed: true }
  | {
      id: string;
      conversationId: string;
      text: string;
      history: { question: string; answer: string }[];
      earlierTurnsOmitted: number;
    };

export type AnswerResult =
  | { status: "answered"; answer: string; conversationId: string }
  | { status: "pending" }
  | { status: "closed" };

type Env = { ROOM_TTL_SECONDS?: string };

const newId = () => crypto.randomUUID().slice(0, 8);
const questionKey = (q: Question) => `q:${String(q.askedAt).padStart(15, "0")}:${q.id}`;

export class Room extends DurableObject<Env> {
  #loaded: Loaded | undefined;
  #waiters = new Set<() => void>();

  get #ttlMs() {
    return Number(this.env.ROOM_TTL_SECONDS ?? 24 * 60 * 60) * 1000;
  }

  async #load(): Promise<Loaded> {
    if (!this.#loaded) {
      const meta = (await this.ctx.storage.get<Meta>("meta")) ?? null;
      const stored = await this.ctx.storage.list<Question>({ prefix: "q:" });
      this.#loaded = { meta, questions: new Map([...stored.values()].map((q) => [q.id, q])) };
    }
    return this.#loaded;
  }

  async #touch() {
    await this.ctx.storage.setAlarm(Date.now() + this.#ttlMs);
  }

  #wake() {
    for (const wake of this.#waiters) wake();
  }

  async #putMeta(meta: Meta) {
    (await this.#load()).meta = meta;
    await this.ctx.storage.put("meta", meta);
    await this.#touch();
    this.#wake();
  }

  async #putQuestion(q: Question) {
    (await this.#load()).questions.set(q.id, q);
    await this.ctx.storage.put(questionKey(q), q);
    await this.#touch();
    this.#wake();
  }

  async #opened() {
    const room = await this.#load();
    if (!room.meta) throw new Error("No expert is listening on that code. Check the code, or ask the expert to open a new helpline.");
    return { meta: room.meta, questions: room.questions };
  }

  async #live() {
    const room = await this.#opened();
    if (room.meta.closedAt) throw new Error("This line was hung up. Ask the expert session to open a new helpline if you need it again.");
    return room;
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

  #isClosed() {
    const meta = this.#loaded?.meta;
    return !meta || Boolean(meta.closedAt);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    this.#loaded = { meta: null, questions: new Map() };
    this.#wake();
  }

  async open() {
    if (!(await this.#load()).meta) await this.#putMeta({ openedAt: Date.now() });
  }

  async ask(text: string, conversationId: string | undefined) {
    const { questions } = await this.#live();
    if (conversationId && ![...questions.values()].some((q) => q.conversationId === conversationId)) {
      throw new Error(`Unknown conversation_id ${conversationId}.`);
    }
    const question: Question = {
      id: newId(),
      conversationId: conversationId ?? newId(),
      text,
      askedAt: Date.now(),
      status: "waiting",
      answer: null,
    };
    await this.#putQuestion(question);
    return question.id;
  }

  async next(waitMs: number): Promise<Delivered | null> {
    await this.#opened();
    await this.#touch();
    return this.#waitFor((): Delivered | null => {
      if (this.#isClosed()) return { closed: true };
      const questions = [...this.#loaded!.questions.values()];
      const q = questions.find((x) => x.status === "waiting");
      if (!q) return null;
      const turns = questions
        .filter((x) => x.conversationId === q.conversationId && x.status === "answered")
        .map((x) => ({ question: x.text, answer: x.answer! }));
      const history = turns.slice(-HISTORY_TURNS);
      return { id: q.id, conversationId: q.conversationId, text: q.text, history, earlierTurnsOmitted: turns.length - history.length };
    }, waitMs);
  }

  async answer(questionId: string, answer: string) {
    const { questions } = await this.#live();
    const q = questions.get(questionId);
    if (!q) throw new Error(`Unknown question_id ${questionId}.`);
    if (q.status === "answered") throw new Error(`Question ${questionId} is already answered.`);
    await this.#putQuestion({ ...q, status: "answered", answer });
  }

  async awaitAnswer(questionId: string, waitMs: number): Promise<AnswerResult> {
    const { questions } = await this.#opened();
    if (!questions.has(questionId)) throw new Error(`Unknown question_id ${questionId}.`);
    const result = await this.#waitFor((): AnswerResult | null => {
      const q = this.#loaded!.questions.get(questionId);
      if (q?.status === "answered") return { status: "answered", answer: q.answer, conversationId: q.conversationId };
      return this.#isClosed() ? { status: "closed" } : null;
    }, waitMs);
    return result ?? { status: "pending" };
  }

  async hangUp(conversationId: string | undefined, force: boolean): Promise<HangUpResult> {
    const { meta, questions } = await this.#opened();
    if (meta.closedAt) return { status: "closed" };
    const since = Date.now() - ACTIVE_MS;
    const others = new Set(
      [...questions.values()]
        .filter((q) => q.conversationId !== conversationId && (q.status === "waiting" || q.askedAt > since))
        .map((q) => q.conversationId),
    );
    if (others.size > 0 && !force) return { status: "others-connected", otherCallers: others.size };
    await this.#putMeta({ ...meta, closedAt: Date.now() });
    return { status: "closed" };
  }
}
