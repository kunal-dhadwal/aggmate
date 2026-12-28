import * as monaco from "monaco-editor/esm/vs/editor/edcore.main";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution";
import { getTypeScriptWorker, typescriptDefaults } from "monaco-editor/esm/vs/language/typescript/monaco.contribution";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import aggmateTypes from "../../../dist/index.d.ts?raw";
import { type SchemaJson, schemaTypes } from "../shared/schema.js";
import mongodbTypes from "./mongodb-types.txt?raw";

self.MonacoEnvironment = { getWorker: (_id, label) => (label === "typescript" ? new TsWorker() : new EditorWorker()) };

// `_doc` only carries a type. Under a name that needs quotes it no longer leads the list of methods.
const suggestedTypes = aggmateTypes.replace(/\b_doc\b(?=: )/g, '"~doc"').replaceAll('["_doc"]', '["~doc"]');

const dark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => monaco.editor.setTheme(dark.matches ? "vs-dark" : "vs");

/** The editor loads its TypeScript support after it is shown; until then asking for it fails. */
async function typeScript() {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getTypeScriptWorker();
    } catch (e) {
      if (attempt >= 100) throw e;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

export interface QueryEditor {
  get(): string;
  set(code: string): void;
  /** The code without its type annotations, ready to run. */
  toJs(): Promise<string>;
  dispose(): void;
}

/** An editor that knows aggmate and the connected schema, so it suggests exactly what VS Code would. */
export function createEditor(element: HTMLElement, schema: SchemaJson, code: string, on: { run(): void; change(code: string): void }): QueryEditor {
  typescriptDefaults.setCompilerOptions({
    target: monaco.languages.typescript.ScriptTarget.ES2020, module: monaco.languages.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    // Without the browser's own globals the suggestions stay about the database.
    lib: ["es2022"], strict: true, allowNonTsExtensions: true,
  });
  typescriptDefaults.setEagerModelSync(true);
  typescriptDefaults.setExtraLibs([
    { filePath: "file:///node_modules/mongodb/index.d.ts", content: mongodbTypes },
    { filePath: "file:///node_modules/aggmate/index.d.ts", content: suggestedTypes },
    { filePath: "file:///schema.ts", content: schemaTypes(schema) },
  ]);
  applyTheme();
  dark.addEventListener("change", applyTheme);

  const model = monaco.editor.createModel(code, "typescript", monaco.Uri.parse("file:///query.ts"));
  const editor = monaco.editor.create(element, {
    model, automaticLayout: true, minimap: { enabled: false }, fontSize: 14, lineHeight: 22, tabSize: 2, scrollBeyondLastLine: false,
    lineNumbersMinChars: 3, folding: false, padding: { top: 12, bottom: 12 }, fixedOverflowWidgets: true, renderLineHighlight: "none",
    // Field names are typed inside quotes, where editors normally stay silent.
    quickSuggestions: { strings: true, other: true, comments: false }, suggest: { showWords: false, preview: true },
    accessibilityLabel: "Query editor",
  } as Parameters<typeof monaco.editor.create>[1]);
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, on.run);
  const typed = editor.onDidChangeModelContent((e) => {
    on.change(model.getValue());
    // Open the list right after a quote, brace or comma, before a letter is typed.
    const text = e.changes.at(-1)?.text ?? "";
    if (!e.isFlush && ['"', '""', "'", "''", "{", "{}", "(", "()", ", ", "{ "].includes(text)) {
      setTimeout(() => editor.trigger("aggmate", "editor.action.triggerSuggest", {}), 0);
    }
  });

  return {
    get: () => model.getValue(),
    set: (value) => {
      editor.pushUndoStop();
      editor.executeEdits("aggmate", [{ range: model.getFullModelRange(), text: value }]);
      editor.pushUndoStop();
      editor.focus();
    },
    async toJs() {
      const worker = await (await typeScript())(model.uri);
      const uri = model.uri.toString();
      const [problem] = await worker.getSyntacticDiagnostics(uri);
      if (problem) {
        const at = model.getPositionAt(problem.start ?? 0);
        const message = typeof problem.messageText === "string" ? problem.messageText : problem.messageText.messageText;
        throw new Error(`Line ${at.lineNumber}: ${message}`);
      }
      return (await worker.getEmitOutput(uri)).outputFiles[0]!.text;
    },
    dispose() {
      dark.removeEventListener("change", applyTheme);
      typed.dispose();
      editor.dispose();
      model.dispose();
    },
  };
}
