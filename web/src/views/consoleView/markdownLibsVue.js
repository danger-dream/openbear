import { shallowRef } from "vue";
import { useReactiveVersion } from "./markdownLibs.js";

// Components that render Markdown or highlighted code import this, so a
// lazily loaded grammar or KaTeX re-renders what showed a plain fallback.
useReactiveVersion(shallowRef(0));
