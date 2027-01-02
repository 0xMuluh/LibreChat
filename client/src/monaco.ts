import { loader } from '@monaco-editor/react';

/** Set by `copyMonaco` in `vite.config.ts`, which puts the files there. */
declare const __MONACO_PATH__: string;

/** Every code editor of the app uses this loader, whose own default is a public CDN. */
loader.config({ paths: { vs: new URL(__MONACO_PATH__, document.baseURI).href } });
