<script lang="ts">
import { MENDABLE, type SourceCheck } from "../../shared/pmd/source-check.js";
import LiveRegion from "../components/LiveRegion.svelte";
import { debounce } from "../utils/debounce.js";
import { MENDED_PROBLEMS, pagesProblem } from "../utils/pmd-pages-problem.js";
import { checkSource } from "./source-draft.js";

/**
 * Under a `.pmd`'s source: the first thing that stops the text from having
 * pages, or that Tandem would correct when the text is applied, and its line. Only advice, and never in the way of applying the text.
 * One check at a time, asked when the typing pauses; text typed during one is
 * checked after it.
 */
const {
  documentId,
  text,
  onGoToLine,
}: {
  documentId: string;
  text: string;
  onGoToLine: (line: number) => void;
} = $props();

/** How long the typing must pause before the text is laid out. */
const PAUSE_MS = 700;
/** The same while the text has a problem an apply may correct. Each such check
 * costs the server a whole save without writing, and a box has one all the time
 * it is being typed. */
const MENDABLE_PAUSE_MS = 2500;

/** How often a check that could not be made is asked again, and how long after. */
const MAX_RETRIES = 4;
const RETRY_MS = 5000;

let found = $state.raw<{ text: string; sentence: string; line: number } | null>(null);
/** The line is where the problem is only in the text that was checked. */
const line = $derived(found && found.text === text ? found.line : 0);
const announced = $derived(
  found ? `${found.line > 0 ? `Line ${found.line}: ` : ""}${found.sentence}` : "",
);

const stop = new AbortController();
let asking = false;
let retries = 0;
let mendable = false;

const mendableIn = (answer: SourceCheck) => MENDABLE.find((c) => c === answer.problems[0]?.code);

function sentenceFor(answer: SourceCheck): string | undefined {
  const mended = answer.mended && mendableIn(answer);
  return mended ? MENDED_PROBLEMS[mended] : pagesProblem({ pages: 0, ...answer })?.sentence;
}

async function check(asked: string): Promise<void> {
  if (asking) return;
  asking = true;
  const answer = await checkSource(documentId, asked, stop.signal);
  asking = false;
  if (stop.signal.aborted) return;
  if (answer) {
    mendable = mendableIn(answer) !== undefined;
    const sentence = sentenceFor(answer);
    found = sentence ? { text: asked, sentence, line: answer.problems[0].line } : null;
  }
  if (text !== asked) later(text);
  // Not known is not "nothing wrong": what was found stays until it is.
  else if (!answer && retries++ < MAX_RETRIES) again(asked);
}

const soon = debounce((asked: string) => void check(asked), PAUSE_MS);
const inAWhile = debounce((asked: string) => void check(asked), MENDABLE_PAUSE_MS);
const again = debounce((asked: string) => void check(asked), RETRY_MS);

function later(asked: string): void {
  soon.cancel();
  inAWhile.cancel();
  (mendable ? inAWhile : soon)(asked);
}

$effect(() => {
  again.cancel();
  retries = 0;
  later(text);
});

$effect(() => () => {
  soon.cancel();
  inAWhile.cancel();
  again.cancel();
  stop.abort();
});
</script>

<!-- `.source-view` has a gap between its rows, so the region that announces is out of flow. -->
<LiveRegion srOnly message={announced} data-testid="source-view-problem-live" />

{#if found}
  <div class="source-view-warning source-problem" data-testid="source-view-problem">
    <span aria-hidden="true">{found.sentence}</span>
    {#if line > 0}
      <button
        type="button"
        class="source-view-btn"
        data-testid="source-view-problem-go"
        onclick={() => onGoToLine(line)}
      >
        Go to line {line}
      </button>
    {/if}
  </div>
{/if}

<style>
  /* The box and the button are `SourceView`'s. */
  .source-problem {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--tandem-space-2) var(--tandem-space-3);
    flex-shrink: 0;
  }
</style>
