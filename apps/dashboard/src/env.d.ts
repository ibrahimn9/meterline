interface ImportMetaEnv {
  /** The public API origin for copyable curl commands (tech spec §4 PUBLIC_API_URL). */
  readonly VITE_PUBLIC_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
