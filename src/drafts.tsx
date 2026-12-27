// The corrections that found another text than the one they were made on: changed meanwhile on
// another device or in another tab, or gone. Nothing is replaced unseen, and what was typed is
// kept on the page until it is dealt with.

import { useSyncExternalStore } from "react";
import type { Correction } from "./engine/corrections.ts";
import { useLang } from "./i18n.ts";

/** `now`: what the segment reads by now; none when its text is gone. */
export type Draft = Correction & { now?: string };

const NONE: Draft[] = [];
const drafts = new Map<string, Draft[]>();
const listeners = new Set<() => void>();
function put(id: string, list: Draft[]) {
  drafts.set(id, list);
  for (const fn of listeners) fn();
}
const sameDraft = (a: Correction, b: Correction) => a.i === b.i && a.into === b.into && a.value === b.value;
const others = (id: string, draft: Correction) => (drafts.get(id) ?? NONE).filter((d) => !sameDraft(d, draft));

export const keepDraft = (id: string, draft: Draft) => put(id, [...others(id, draft), draft]);

/** Whether closing the page would lose some. */
export const hasDrafts = () => [...drafts.values()].some((list) => list.length > 0);
export const dropDrafts = () => drafts.clear();

export function Drafts({ id, onSave }: { id: string; onSave?: (c: Correction) => void }) {
  const { t } = useLang();
  const list = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => drafts.get(id) ?? NONE,
  );
  const drop = (d: Draft) => put(id, others(id, d));
  return list.map((d) => (
    <div key={`${d.i} ${d.into} ${d.value}`} className="proposal" role="alert">
      <p>
        {d.now === undefined
          ? t(`The text you corrected is no longer there. Segment ${d.i + 1}, as you typed it: “${d.value}”`, `Le texte que vous corrigiez n'est plus là. Segment ${d.i + 1}, tel que vous l'avez tapé : « ${d.value} »`)
          : t(`Segment ${d.i + 1} changed elsewhere while you corrected it. It now reads: “${d.now}”. You typed: “${d.value}”`, `Le segment ${d.i + 1} a changé ailleurs pendant que vous le corrigiez. Il dit maintenant : « ${d.now} ». Vous avez tapé : « ${d.value} »`)}
      </p>
      <div className="row">
        {d.now !== undefined && onSave ? (
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              drop(d);
              onSave({ ...d, was: d.now! });
            }}
          >
            {t("Use mine", "Mettre la mienne")}
          </button>
        ) : null}
        <button type="button" className="link" onClick={() => drop(d)}>
          {d.now === undefined ? t("Close", "Fermer") : t("Leave it", "Laisser")}
        </button>
      </div>
    </div>
  ));
}
