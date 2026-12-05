const EMBEDDING_PATTERNS = [
  /embed/i,
  /\bbge-/i,
  /\be5-/i,
  /\bgte-/i,
  /\bminilm\b/i,
  /\ball-minilm\b/i,
  /\bsnowflake-arctic-embed\b/i,
  /\bmxbai-embed\b/i,
  /\bnomic-embed\b/i,
];

export function isEmbeddingModel(modelName: string): boolean {
  return EMBEDDING_PATTERNS.some((re) => re.test(modelName));
}
