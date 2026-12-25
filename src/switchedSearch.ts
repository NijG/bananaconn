// "한/영 바꿔 찾기": a search that found nothing, offered again with the typed
// keys read on the other keyboard ("tjqj" → "서버", "ㅈ듀" → "web") when that
// finds something. One button and one click rule for every search box that
// offers it (session list, settings, shortcuts, snippets, credentials).

import { otherKeyboard } from "./hangulKeys";
import { icon } from "./icons";
import { userText } from "./i18n";
import { esc, searchTerms } from "./ui";

/** The button for `typed`, or "" when the switched text finds nothing.
 * `finds` is asked once, with the switched text's words: call this only for
 * an empty result (it is one more pass over what is searched). */
export function switchedSearchButton(typed: string, finds: (terms: string[]) => boolean): string {
  const other = otherKeyboard(typed.trim());
  if (!other || !finds(searchTerms(other))) return "";
  return `<button type="button" class="btn btn-sm" data-search-other="${esc(other)}" title="한/영 키가 바뀐 채 입력한 것 같을 때: 같은 키를 반대 자판으로 읽은 글자로 찾습니다">${icon("Keyboard", 14)}${esc(`한/영 바꿔 찾기: ${userText(other)}`)}</button>`;
}

/** A click on the button anywhere in `container`: the search box gets the
 * switched text and searches again (its own input handler), keeping focus. */
export function onSwitchedSearch(container: HTMLElement, search: HTMLInputElement) {
  container.addEventListener("click", (e) => {
    const other = (e.target as HTMLElement).closest<HTMLElement>("[data-search-other]")?.dataset.searchOther;
    if (other === undefined) return;
    search.value = other;
    search.dispatchEvent(new Event("input"));
    search.focus();
  });
}
