/**
 * questionnaire — the shape of the `ask_user_question` tool call.
 *
 * Copied from gentle-pi, where the schema was built with `typebox`. That package is
 * not resolvable from an extension directory (it exists only inside pi's own bundle),
 * so the schema is a plain JSON Schema object and the types are declared by hand. The
 * two must be kept in step: the limits below are the single source for both.
 */

/** Maximum number of questions accepted by one questionnaire. */
export const MAX_QUESTIONS = 4;

/** Minimum number of authored options per question. */
export const MIN_OPTIONS = 2;

/** Maximum number of authored options per question. */
export const MAX_OPTIONS = 4;

/** Maximum length of a question header chip. */
export const MAX_HEADER_LENGTH = 16;

/** Maximum length of an authored option label. */
export const MAX_LABEL_LENGTH = 60;

/**
 * Label of the free-text row that the view always appends after the authored
 * options. Authors must not create an option that collides with it.
 */
export const CUSTOM_ROW_LABEL = "Type something.";

/** One authored option as received from the tool call. */
export interface OptionData {
  /** Short user-facing option label. */
  label: string;
  /** One-line explanation shown under the label. */
  description: string;
  /** Optional markdown-flavored preview shown beside the focused option. */
  preview?: string;
}

/** One authored question as received from the tool call. */
export interface QuestionData {
  /** The full question text. */
  question: string;
  /** Short progress header, at most `MAX_HEADER_LENGTH` characters. */
  header: string;
  /** Two to four ordered options. */
  options: OptionData[];
  /** Allow selecting more than one option for this question. */
  multiSelect?: boolean;
  /**
   * Index of the recommended option, for callers embedding the view directly
   * (such as pi-goal-x). Not part of the tool schema: the model cannot set it.
   */
  recommended?: number;
}

/** Validated tool parameters for the questionnaire. */
export interface QuestionParams {
  /** One to four questions rendered as a single questionnaire. */
  questions: QuestionData[];
}

const OptionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    label: {
      type: "string",
      maxLength: MAX_LABEL_LENGTH,
      description: "Short user-facing option label",
    },
    description: { type: "string", description: "One-line explanation shown under the label" },
    preview: {
      type: "string",
      description: "Optional markdown-flavored preview shown beside the focused option",
    },
  },
  required: ["label", "description"],
} as const;

const QuestionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    question: { type: "string", description: "The full question text" },
    header: {
      type: "string",
      maxLength: MAX_HEADER_LENGTH,
      description: "Short progress header, at most 16 characters",
    },
    options: {
      type: "array",
      items: OptionSchema,
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      description: "Two to four ordered options",
    },
    multiSelect: {
      type: "boolean",
      default: false,
      description: "Allow selecting more than one option for this question",
    },
  },
  required: ["question", "header", "options"],
} as const;

/**
 * Parameters for the native `ask_user_question` tool: one to four questions rendered
 * together as a single questionnaire.
 */
export const QuestionParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    questions: {
      type: "array",
      items: QuestionSchema,
      minItems: 1,
      maxItems: MAX_QUESTIONS,
      description: "One to four questions rendered as a single questionnaire",
    },
  },
  required: ["questions"],
} as const;
