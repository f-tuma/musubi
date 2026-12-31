import { SOURCE_LANGUAGE, type Language } from "@musubi/i18n";

/**
 * The language of every text this server writes itself. One for everybody,
 * because no person can choose a language yet; docs/i18n.md says what replaces it.
 */
export const READER_LANGUAGE: Language = SOURCE_LANGUAGE;
