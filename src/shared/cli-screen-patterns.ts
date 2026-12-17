import { z } from "zod";

/**
 * The CLI screen patterns (docs/needs-you.md#screen-patterns): how Hivemind Server.app's broker reads a terminal of Codex
 * or Claude Code, for Wake up's readiness check and the prompt check of "Waiting at its terminal", and, with the login
 * rules too, for the check of a launch no agent has joined from ("Not joined"). The data lives in
 * cli-screen-patterns.json beside this file, which the macOS build embeds (macos/Package.swift); the reading itself is
 * Swift's (WakeScreen). This is the file's shape, and the shape of the fixtures in cli-screen-fixtures/, which the Swift
 * tests read with the patterns and the TypeScript tests check here.
 */

const id = z.string().regex(/^[a-z]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/);
const character = z.string().refine(value => Array.from(value).length === 1, { message: "one character" });

export const screenPatternsSchema = z.object({
  $comment: z.string(),
  version: z.number().int().positive(),
  bottomLines: z.number().int().positive().max(200),
  characters: z.object({
    composerPrompts: z.array(character).min(1),
    borders: z.array(character),
    box: z.array(character).min(1),
    rule: z.array(character).min(1),
    menuPointers: z.array(character).min(1),
  }).strict(),
  ruleMinLength: z.number().int().positive(),
  footerWithinLines: z.number().int().positive(),
  optionNumberMaxDigits: z.number().int().positive(),
  optionSeparators: z.array(z.string().min(1)).min(1),
  words: z.array(z.object({
    id,
    kind: z.enum(["prompt", "busy", "footer", "login"]),
    cli: z.array(z.enum(["claude", "codex", "cursor"])).min(1),
    texts: z.array(z.string().min(1).refine(text => text === text.toLowerCase(), { message: "lowercase" })).min(1),
    about: z.string().min(1),
  }).strict()).min(1),
  structural: z.array(z.object({
    id,
    kind: z.enum(["prompt", "ready", "unknown", "clear"]),
    about: z.string().min(1),
  }).strict()),
}).strict();
export type ScreenPatterns = z.infer<typeof screenPatternsSchema>;

/** What the patterns make of a screen: the readiness Wake up reads, and the rule that decided. */
export const SCREEN_READINESS = ["ready", "prompt", "busy", "unknown"] as const;

/**
 * One fixture (macos/Sources/HivemindKit/ScreenFixture.swift writes them from Hivemind Server's Debug menu): the bottom
 * lines of a pane, redacted, and what the patterns of version `patterns` decided, with a prompt's words for a prompt,
 * and the login problem the screen shows (`login`: the rule of its lowest line and the words of its lines), if any.
 */
export const screenFixtureSchema = z.object({
  fixture: z.literal(1),
  patterns: z.number().int().positive(),
  note: z.string().min(1),
  expect: z.object({
    readiness: z.enum(SCREEN_READINESS),
    rule: id,
    text: z.string().min(1).optional(),
    login: z.object({ rule: id, text: z.string().min(1) }).strict().optional(),
  }).strict(),
  screen: z.array(z.string()),
}).strict();
export type ScreenFixture = z.infer<typeof screenFixtureSchema>;
