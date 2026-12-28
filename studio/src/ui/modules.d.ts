declare module "monaco-editor/esm/vs/editor/edcore.main" {
  export * from "monaco-editor";
}
declare module "monaco-editor/esm/vs/language/typescript/monaco.contribution" {
  import type { languages, Uri } from "monaco-editor";
  export const typescriptDefaults: languages.typescript.LanguageServiceDefaults;
  export const getTypeScriptWorker: () => Promise<(...uris: Uri[]) => Promise<languages.typescript.TypeScriptWorker>>;
}
declare module "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution";
