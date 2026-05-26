import type { IncomingMessage, ServerResponse } from "node:http";
import { context, reddit, redis } from "@devvit/web/server";
import type {
  OnCommentSubmitRequest,
  OnPostSubmitRequest,
  PartialJsonValue,
  TriggerResponse,
  UiResponse,
} from "@devvit/web/shared";
import type { T1, T3 } from "@devvit/shared-types/tid.js";
import {
  ApiEndpoint,
  type DecrementRequest,
  type DecrementResponse,
  type IncrementRequest,
  type IncrementResponse,
  type InitResponse,
} from "../shared/api.ts";
import { once } from "node:events";

export async function serverOnRequest(
  req: IncomingMessage,
  rsp: ServerResponse,
): Promise<void> {
  try {
    await onRequest(req, rsp);
  } catch (err) {
    const msg = `server error; ${err instanceof Error ? err.stack : err}`;
    console.error(msg);
    writeJSON<ErrorResponse>(500, { error: msg, status: 500 }, rsp);
  }
}

async function onRequest(
  req: IncomingMessage,
  rsp: ServerResponse,
): Promise<void> {
  const url = req.url;

  if (!url || url === "/") {
    writeJSON<ErrorResponse>(404, { error: "not found", status: 404 }, rsp);
    return;
  }

  const endpoint = url as ApiEndpoint;

  let body: ApiResponse | UiResponse | ErrorResponse;
  switch (endpoint) {
    case ApiEndpoint.Init:
      body = await onInit();
      break;
    case ApiEndpoint.Increment:
      body = await onIncrement(req);
      break;
    case ApiEndpoint.Decrement:
      body = await onDecrement(req);
      break;
    case ApiEndpoint.OnPostCreate:
      body = await onMenuNewPost();
      break;
    case ApiEndpoint.OnAppInstall:
      body = await onAppInstall();
      break;
    case ApiEndpoint.OnCommentSubmit:
      body = await onCommentSubmit(req);
      break;
    case ApiEndpoint.OnPostSubmit:
      body = await onPostSubmit(req);
      break;
    default:
      endpoint satisfies never;
      body = { error: "not found", status: 404 };
      break;
  }

  writeJSON<PartialJsonValue>("status" in body ? body.status : 200, body, rsp);
}

type ApiResponse = InitResponse | IncrementResponse | DecrementResponse;

type ErrorResponse = {
  error: string;
  status: number;
};

function getPostId(): string {
  if (!context.postId) {
    throw Error("no post ID");
  }
  return context.postId;
}

function getPostCountKey(postId: string): string {
  return `count:${postId}`;
}

async function onInit(): Promise<InitResponse> {
  const postId = getPostId();
  const count = Number((await redis.get(getPostCountKey(postId))) ?? 0);
  return {
    type: "init",
    postId,
    count,
    username: context.username ?? "user",
  };
}

async function onIncrement(req: IncomingMessage): Promise<IncrementResponse> {
  const postId = getPostId();
  const { amount } = await readJSON<IncrementRequest>(req).catch(() => ({
    amount: 1,
  }));
  const incrementBy = Number.isFinite(amount) ? amount : 1;
  const count = await redis.incrBy(getPostCountKey(postId), incrementBy);
  return {
    type: "increment",
    postId,
    count,
  };
}

async function onDecrement(req: IncomingMessage): Promise<DecrementResponse> {
  const postId = getPostId();
  const { amount } = await readJSON<DecrementRequest>(req).catch(() => ({
    amount: 1,
  }));
  const parsedAmount = typeof amount === "number" ? amount : Number(amount);
  const decrementBy = Number.isFinite(parsedAmount) ? parsedAmount : 1;
  const count = Number(
    await redis.incrBy(getPostCountKey(postId), -decrementBy),
  );
  return {
    type: "decrement",
    postId,
    count,
  };
}

async function onMenuNewPost(): Promise<UiResponse> {
  const post = await reddit.submitCustomPost({ title: context.appName });
  return {
    showToast: { text: `Post ${post.id} created.`, appearance: "success" },
    navigateTo: post.url,
  };
}

async function onAppInstall(): Promise<TriggerResponse> {
  await reddit.submitCustomPost({
    title: "medusa-mod2",
  });

  return {};
}

const MEDUSA_SIGNATURE = "**Medusa**";

const TOXIC_WORDS = [
  "damn",
  "hell",
  "shit",
  "fuck",
  "bitch",
  "asshole",
  "bastard",
  "dick",
  "piss",
  "crap",
];

const SPAM_PHRASES = [
  "click here",
  "free money",
  "dm me",
  "crypto giveaway",
  "buy now",
  "limited offer",
  "work from home",
  "make money fast",
  "nigerian prince",
  "verify your account",
];

const FORBIDDEN_LINK_HOSTS = [
  "bit.ly",
  "tinyurl.com",
  "goo.gl",
  "t.co",
  "rb.gy",
  "cutt.ly",
  "is.gd",
  "ow.ly",
  "telegram.me",
  "t.me",
];

const URL_PATTERN = /https?:\/\/[^\s)>\]]+/gi;

type ViolationKind = "toxic" | "spam" | "forbidden_link";

type ModerationScan = {
  violations: ViolationKind[];
  isSpam: boolean;
  summary: string;
};

function toThingId(id: string, prefix: "t1_" | "t3_"): T1 | T3 {
  if (id.startsWith(prefix)) {
    return id as T1 | T3;
  }
  return `${prefix}${id}` as T1 | T3;
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function scanContent(text: string): ModerationScan {
  const normalized = normalizeText(text);
  const violations: ViolationKind[] = [];

  if (TOXIC_WORDS.some((word) => new RegExp(`\\b${word}\\b`, "i").test(normalized))) {
    violations.push("toxic");
  }

  const lower = text.toLowerCase();
  if (
    SPAM_PHRASES.some((phrase) => lower.includes(phrase)) ||
    /(.)\1{9,}/.test(text) ||
    (text.length > 20 && text.replace(/[^A-Z]/g, "").length / text.length > 0.7)
  ) {
    violations.push("spam");
  }

  const urls = text.match(URL_PATTERN) ?? [];
  const hasForbiddenLink = urls.some((url) => {
    try {
      const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
      return FORBIDDEN_LINK_HOSTS.some(
        (blocked) => host === blocked || host.endsWith(`.${blocked}`),
      );
    } catch {
      return false;
    }
  });
  if (hasForbiddenLink) {
    violations.push("forbidden_link");
  }

  const isSpam = violations.includes("spam");
  const summary = violations
    .map((kind) => {
      switch (kind) {
        case "toxic":
          return "toxic language";
        case "spam":
          return "spam patterns";
        case "forbidden_link":
          return "forbidden links";
      }
    })
    .join(", ");

  return { violations, isSpam, summary };
}

function isAppAuthor(authorName: string | undefined): boolean {
  if (!authorName) {
    return false;
  }
  const author = authorName.toLowerCase();
  const appSlug = (context.appSlug ?? context.appName).toLowerCase();
  return author === appSlug || author.includes("medusa-mod");
}

function isMedusaWarning(text: string): boolean {
  return text.includes(MEDUSA_SIGNATURE) || /^medusa:/i.test(text.trim());
}

async function enforceModeration(options: {
  thingId: T1 | T3;
  replyTargetId: T1 | T3;
  text: string;
  authorName?: string;
  contentLabel: "post" | "comment";
}): Promise<TriggerResponse> {
  const { thingId, replyTargetId, text, authorName, contentLabel } = options;

  if (isAppAuthor(authorName) || isMedusaWarning(text)) {
    return {};
  }

  const scan = scanContent(text);
  if (scan.violations.length === 0) {
    return {};
  }

  try {
    await reddit.submitComment({
      id: replyTargetId,
      text: `${MEDUSA_SIGNATURE}: This ${contentLabel} was automatically removed for ${scan.summary}. Please review the subreddit rules.`,
      runAs: "APP",
    });
    await reddit.remove(thingId, scan.isSpam);
  } catch (err) {
    console.error(`Medusa moderation failed for ${thingId}:`, err);
  }

  return {};
}

async function onCommentSubmit(
  req: IncomingMessage,
): Promise<TriggerResponse> {
  const input = await readJSON<OnCommentSubmitRequest>(req);
  const comment = input.comment;
  const author = input.author;

  if (!comment?.id || !comment.body) {
    return {};
  }

  const thingId = toThingId(comment.id, "t1_");
  const replyTargetId = comment.parentId.startsWith("t3_")
    ? toThingId(comment.parentId, "t3_")
    : toThingId(comment.parentId, "t1_");

  return enforceModeration({
    thingId,
    replyTargetId,
    text: comment.body,
    authorName: author?.name ?? comment.author,
    contentLabel: "comment",
  });
}

async function onPostSubmit(req: IncomingMessage): Promise<TriggerResponse> {
  const input = await readJSON<OnPostSubmitRequest>(req);
  const post = input.post;
  const author = input.author;

  if (!post?.id) {
    return {};
  }

  const text = [post.title, post.selftext, post.url].filter(Boolean).join("\n");
  if (!text.trim()) {
    return {};
  }

  const thingId = toThingId(post.id, "t3_");

  return enforceModeration({
    thingId,
    replyTargetId: thingId,
    text,
    authorName: author?.name,
    contentLabel: "post",
  });
}

function writeJSON<T extends PartialJsonValue>(
  status: number,
  json: Readonly<T>,
  rsp: ServerResponse,
): void {
  const body = JSON.stringify(json);
  const len = Buffer.byteLength(body);
  rsp.writeHead(status, {
    "Content-Length": len,
    "Content-Type": "application/json",
  });
  rsp.end(body);
}

async function readJSON<T>(req: IncomingMessage): Promise<T> {
  const chunks: Uint8Array[] = [];
  req.on("data", (chunk) => chunks.push(chunk));
  await once(req, "end");
  return JSON.parse(`${Buffer.concat(chunks)}`);
}
