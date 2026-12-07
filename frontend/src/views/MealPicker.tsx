import clsx from "clsx";
import { BookOpen, Check, ExternalLink, Link2, PartyPopper, PencilLine, Plus, Search, Soup, Star, Store, Trash2, X } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "../components/Toaster";
import { Avatar, Button, Dialog, Input, Label, Spinner } from "../components/ui";
import type { Meal, Person, PlanEntry, Slot } from "../lib/api";
import { formatDate, formatRelativeDay, formatWeekday, fromISO, toISO, weekStart } from "../lib/dates";
import { mealLabel, seatsFor } from "../lib/plan";
import {
  slotMap,
  useAssign,
  useImportRecipe,
  useMeals,
  usePlanSlots,
  usePreviousMeal,
  useSaveMeal,
  useSetGuests,
  useUnassign,
} from "../lib/queries";

export interface PickerTarget {
  date: string;
  slot: Slot;
  personIds: number[];
}

type Option =
  | { kind: "meal"; meal: Meal }
  | { kind: "create"; name: string }
  /** Plan the typed text just this once, without adding it to the meal library. */
  | { kind: "temp"; name: string };

export function MealPicker({
  target,
  people,
  entries,
  onClose,
}: {
  target: PickerTarget | null;
  people: Person[];
  /** All plan entries for the target's date + slot. */
  entries: PlanEntry[];
  onClose: () => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onClose={onClose}
      title={target ? (target.slot === "lunch" ? "Lunch" : "Dinner") : ""}
      subtitle={target ? formatDate(fromISO(target.date)) : undefined}
    >
      {target && <PickerBody key={`${target.date}-${target.slot}`} target={target} people={people} entries={entries} onDone={onClose} />}
    </Dialog>
  );
}

function PickerBody({
  target,
  people,
  entries,
  onDone,
}: {
  target: PickerTarget;
  people: Person[];
  entries: PlanEntry[];
  onDone: () => void;
}) {
  const [selected, setSelected] = useState<number[]>(target.personIds);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const deferredQuery = useDeferredValue(query.trim());
  const listRef = useRef<HTMLUListElement>(null);

  const { data: meals = [], isFetching, isPlaceholderData } = useMeals({
    q: deferredQuery || undefined,
    sort: deferredQuery ? "name" : "frequent",
    limit: 40,
  });
  const assign = useAssign();
  const unassign = useUnassign();
  // True while the visible list still belongs to an older search text.
  const stale = deferredQuery !== query.trim() || isPlaceholderData;
  const [pendingEnter, setPendingEnter] = useState(false);

  const selectedEntries = entries.filter((e) => selected.includes(e.person_id));
  const currentMealIds = new Set(selectedEntries.flatMap((e) => (e.meal && !e.leftovers ? [e.meal.id] : [])));
  const seats = seatsFor(people, entries);
  const nameOf = (id: number | null) => people.find((p) => p.id === id)?.name ?? "";
  // Selected kids who would stop eating along with the person they follow.
  const splitting = people.filter(
    (p) => selected.includes(p.id) && p.follows_person_id != null && !entries.some((e) => e.person_id === p.id),
  );

  // Leftovers come from the last meal of the selected people (kids: of who they follow).
  const sourceIds = [
    ...new Set(selected.flatMap((id) => [id, ...people.filter((p) => p.id === id && p.follows_person_id != null).map((p) => p.follows_person_id!)])),
  ];
  const { data: previous } = usePreviousMeal(target.date, target.slot, sourceIds);
  const leftoverMeal = previous?.meal ?? null;
  const leftoverTemp = previous?.temporary_meal ?? null;
  const leftoverName = leftoverMeal?.name ?? leftoverTemp;

  const chooseLeftovers = () => {
    if (!leftoverName || !selected.length || assign.isPending) return;
    assign.mutate(
      {
        date: target.date,
        slot: target.slot,
        person_ids: selected,
        ...(leftoverMeal ? { meal_id: leftoverMeal.id } : { temporary_meal: leftoverTemp! }),
        leftovers: true,
      },
      { onSuccess: onDone },
    );
  };

  // Eating out: prefill the place when the selected people already eat out here.
  const currentOut = selectedEntries.find((e) => e.eating_out);
  const [outOpen, setOutOpen] = useState(false);
  const [outNote, setOutNote] = useState(currentOut?.note ?? "");
  const chooseEatingOut = () => {
    if (!selected.length || assign.isPending) return;
    assign.mutate(
      { date: target.date, slot: target.slot, person_ids: selected, eating_out: true, note: outNote.trim() || null },
      { onSuccess: onDone },
    );
  };

  const options = useMemo<Option[]>(() => {
    const q = deferredQuery.toLowerCase();
    // Exact match first, then names starting with the search text, then the rest.
    const rank = (m: Meal) => (m.name.toLowerCase() === q ? 0 : m.name.toLowerCase().startsWith(q) ? 1 : 2);
    const sorted = q ? [...meals].sort((a, b) => rank(a) - rank(b)) : meals;
    const opts: Option[] = sorted.map((meal) => ({ kind: "meal", meal }));
    if (q && !meals.some((m) => m.name.toLowerCase() === q)) {
      const name = deferredQuery.replace(/\s+/g, " ");
      opts.push({ kind: "create", name }, { kind: "temp", name });
    }
    return opts;
  }, [meals, deferredQuery]);

  useEffect(() => setActive(0), [deferredQuery]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (opt: Option) => {
    if (!selected.length || assign.isPending) return;
    assign.mutate(
      {
        date: target.date,
        slot: target.slot,
        person_ids: selected,
        ...(opt.kind === "meal"
          ? { meal_id: opt.meal.id }
          : opt.kind === "create"
            ? { meal_name: opt.name }
            : { temporary_meal: opt.name }),
      },
      { onSuccess: onDone },
    );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, options.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Don't pick from a list that doesn't match what was typed yet; wait for fresh results.
      if (stale) setPendingEnter(true);
      else if (options[active]) choose(options[active]);
    }
  };

  useEffect(() => {
    if (pendingEnter && !stale) {
      setPendingEnter(false);
      if (options[0]) choose(options[0]);
    }
  }, [pendingEnter, stale, options]);

  // Creating a meal with a recipe link (and maybe importing the recipe) instead of just a name.
  const [newMeal, setNewMeal] = useState<string | null>(null);
  const saveMeal = useSaveMeal();
  const importer = useImportRecipe();
  const [newMealError, setNewMealError] = useState<string | null>(null);
  const createWithLink = (name: string, url: string, doImport: boolean) => {
    if (!selected.length) return;
    setNewMealError(null);
    saveMeal.mutate(
      { name, recipe_url: url || null },
      {
        onError: (err) => setNewMealError(err.message),
        onSuccess: (meal) =>
          assign.mutate(
            { date: target.date, slot: target.slot, person_ids: selected, meal_id: meal.id },
            {
              onSuccess: () => {
                if (!doImport || !url) return onDone();
                // The meal is planned either way; a failed import only means no recipe to show.
                importer.mutate(meal.id, {
                  onSuccess: () => toast.success(`Added “${meal.name}” with its recipe`),
                  onError: (err) => toast.error(`Added “${meal.name}”. ${err.message}`),
                  onSettled: onDone,
                });
              },
            },
          ),
      },
    );
  };

  const toggle = (id: number) =>
    setSelected((s) => (s.includes(id) ? (s.length > 1 ? s.filter((x) => x !== id) : s) : [...s, id]));

  return (
    <div className="flex flex-col gap-4">
      <Guests date={target.date} slot={target.slot} />
      {people.length > 1 && (
        <div>
          <div className="mb-2 flex items-center justify-between text-sm font-medium text-stone-700 dark:text-stone-300">
            Who's eating?
            {selected.length < people.length && (
              <button
                type="button"
                className="cursor-pointer text-xs font-medium text-brand-600 hover:underline"
                onClick={() => setSelected(people.map((p) => p.id))}
              >
                Everyone
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {people.map((p) => {
              const on = selected.includes(p.id);
              const seat = seats.find((x) => x.person.id === p.id);
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggle(p.id)}
                  className={clsx(
                    "flex cursor-pointer items-center gap-2 rounded-full py-1 pl-1 pr-3 text-sm ring-1 transition",
                    on
                      ? "bg-stone-900 text-white ring-stone-900 dark:bg-white dark:text-stone-900 dark:ring-white"
                      : "bg-white text-stone-600 ring-stone-200 hover:ring-stone-300 dark:bg-stone-900 dark:text-stone-400 dark:ring-stone-700",
                  )}
                >
                  <Avatar person={p} size="sm" />
                  <span className="font-medium">{p.name}</span>
                  {seat?.entry ? (
                    <span className={clsx("max-w-36 truncate text-xs", on ? "opacity-70" : "opacity-60")}>
                      · {seat.inherited ? `with ${nameOf(p.follows_person_id)}` : mealLabel(seat.entry)}
                    </span>
                  ) : (
                    p.follows_person_id != null && (
                      <span className={clsx("text-xs", on ? "opacity-70" : "opacity-60")}>· eats with {nameOf(p.follows_person_id)}</span>
                    )
                  )}
                </button>
              );
            })}
          </div>
          {splitting.length > 0 && (
            <p className="mt-2 text-xs text-stone-500">
              {splitting.map((p) => p.name).join(", ")} will get {splitting.length === 1 ? "a separate meal" : "separate meals"} instead of
              eating along. Clear it later to go back.
            </p>
          )}
        </div>
      )}

      {newMeal !== null ? (
        <NewMealForm
          initialName={newMeal}
          busy={saveMeal.isPending || assign.isPending}
          importing={importer.isPending}
          error={newMealError}
          onBack={() => {
            setNewMeal(null);
            setNewMealError(null);
          }}
          onSubmit={createWithLink}
        />
      ) : (
      <>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Search meals or type a new one…"
          role="combobox"
          aria-expanded="true"
          aria-controls="meal-options"
          aria-activedescendant={options[active] ? `meal-opt-${active}` : undefined}
          className="h-11 w-full rounded-xl bg-stone-100 pl-9 pr-9 text-[0.9375rem] outline-none ring-brand-500 transition placeholder:text-stone-400 focus:bg-white focus:ring-2 dark:bg-stone-800 dark:focus:bg-stone-900"
        />
        {isFetching && <Spinner className="absolute right-3 top-3 size-4 text-stone-400" />}
      </div>

      {!query && leftoverName && previous?.date && previous.slot && (
        <button
          type="button"
          onClick={chooseLeftovers}
          disabled={assign.isPending}
          className="-mt-1 flex cursor-pointer items-center gap-3 rounded-xl bg-amber-50 px-3 py-2.5 text-left ring-1 ring-amber-200/80 transition hover:bg-amber-100 dark:bg-amber-950/30 dark:ring-amber-800/50 dark:hover:bg-amber-950/60"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-200/70 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300">
            <Soup className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">Just leftovers: {leftoverName}</span>
            <span className="block text-xs text-stone-500">
              From {formatWeekday(fromISO(previous.date), true)} {previous.slot === "lunch" ? "lunch" : "dinner"}
            </span>
          </span>
        </button>
      )}

      {!query &&
        (outOpen ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              chooseEatingOut();
            }}
            className="-mt-1 flex items-center gap-2 rounded-xl bg-sky-50 p-2 ring-1 ring-sky-200/80 dark:bg-sky-950/30 dark:ring-sky-800/50"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-sky-200/70 text-sky-800 dark:bg-sky-900/60 dark:text-sky-300">
              <Store className="size-4" />
            </span>
            <input
              autoFocus
              value={outNote}
              maxLength={100}
              onChange={(e) => setOutNote(e.target.value)}
              placeholder="Where? (optional)"
              aria-label="Where are you eating?"
              className="h-9 min-w-0 flex-1 rounded-lg bg-white px-2.5 text-sm outline-none ring-1 ring-sky-200 focus:ring-2 focus:ring-sky-500 dark:bg-stone-900 dark:ring-sky-800"
            />
            <Button type="submit" size="sm" variant="primary" disabled={assign.isPending}>
              Save
            </Button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setOutOpen(true)}
            className={clsx(
              "flex cursor-pointer items-center gap-3 rounded-xl bg-sky-50 px-3 py-2.5 text-left ring-1 ring-sky-200/80 transition hover:bg-sky-100 dark:bg-sky-950/30 dark:ring-sky-800/50 dark:hover:bg-sky-950/60",
              !leftoverName && "-mt-1",
            )}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-sky-200/70 text-sky-800 dark:bg-sky-900/60 dark:text-sky-300">
              <Store className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">
                {currentOut ? `Eating out${currentOut.note ? `: ${currentOut.note}` : ""}` : "Eating out"}
              </span>
              <span className="block text-xs text-stone-500">Restaurant, invitation… doesn't count as a meal</span>
            </span>
          </button>
        ))}

      <ul ref={listRef} id="meal-options" role="listbox" className="-mx-2 max-h-80 overflow-y-auto">
        {!query && meals.length > 0 && (
          <li className="px-2 pb-1 text-xs font-medium uppercase tracking-wide text-stone-400">Most planned</li>
        )}
        {options.map((opt, i) => (
          <li
            key={opt.kind === "meal" ? opt.meal.id : opt.kind}
            id={`meal-opt-${i}`}
            data-index={i}
            role="option"
            aria-selected={i === active}
            onMouseMove={() => setActive(i)}
            onClick={() => choose(opt)}
            className={clsx(
              "flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2",
              i === active && "bg-stone-100 dark:bg-stone-800",
            )}
          >
            {opt.kind === "temp" ? (
              <>
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400">
                  <PencilLine className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">
                    Add <span className="font-semibold">“{opt.name}”</span> as temporary meal
                  </span>
                  <span className="block text-xs text-stone-500">Just this once, not saved to your meals</span>
                </span>
              </>
            ) : opt.kind === "create" ? (
              <>
                <span className="flex size-8 items-center justify-center rounded-lg bg-brand-100 text-brand-700 dark:bg-brand-900/50 dark:text-brand-200">
                  <Plus className="size-4" />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm">
                  Create <span className="font-semibold">“{opt.name}”</span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setNewMeal(opt.name);
                  }}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-stone-500 ring-1 ring-stone-200 hover:bg-white hover:text-brand-700 hover:ring-brand-200 dark:ring-stone-700 dark:hover:bg-stone-900 dark:hover:text-brand-300"
                >
                  <Link2 className="size-3.5" /> Add link
                </button>
              </>
            ) : (
              <MealOption meal={opt.meal} current={currentMealIds.has(opt.meal.id)} />
            )}
          </li>
        ))}
        {!options.length && !isFetching && (
          <li className="px-2 py-8 text-center text-sm text-stone-500">
            Your meal library is empty. Type a name to add your first meal.
          </li>
        )}
      </ul>
      </>
      )}

      {selectedEntries.length > 0 && newMeal === null && (
        <div className="-mx-5 -mb-4 flex items-center justify-between gap-3 border-t border-stone-100 bg-stone-50/60 px-5 py-3 dark:border-stone-800 dark:bg-stone-950/40">
          <span className="truncate text-sm text-stone-500">
            {selectedEntries.length === 1
              ? `Planned: ${mealLabel(selectedEntries[0])}`
              : `${selectedEntries.length} people have something planned`}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950/50"
            disabled={unassign.isPending}
            onClick={() => unassign.mutate(selectedEntries.map((e) => e.id), { onSuccess: onDone })}
          >
            <Trash2 className="size-4" /> Clear
          </Button>
        </div>
      )}
    </div>
  );
}

function MealOption({ meal, current }: { meal: Meal; current: boolean }) {
  return (
    <>
      <span
        className={clsx(
          "flex size-8 shrink-0 items-center justify-center rounded-lg text-sm font-semibold",
          current ? "bg-brand-600 text-white" : "bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400",
        )}
      >
        {current ? <Check className="size-4" /> : meal.name.charAt(0).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <span className="truncate">{meal.name}</span>
          {meal.favorite && <Star className="size-3.5 shrink-0 fill-amber-400 text-amber-400" />}
          {meal.has_recipe ? (
            <BookOpen className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="Recipe saved" />
          ) : (
            meal.recipe_url && <ExternalLink className="size-3.5 shrink-0 text-stone-400" />
          )}
        </span>
        <span className="block text-xs text-stone-500">
          {meal.usage_count
            ? `${meal.usage_count}× planned${meal.last_planned ? ` · ${formatRelativeDay(meal.last_planned)}` : ""}`
            : "Not planned yet"}
        </span>
      </span>
    </>
  );
}

/** Guests are about the whole lunch or dinner, not one person. Saved with its own button. */
function Guests({ date, slot }: { date: string; slot: Slot }) {
  const { data } = usePlanSlots(toISO(weekStart(fromISO(date))));
  const info = slotMap(data).get(`${date}|${slot}`);
  const setGuests = useSetGuests();
  // Open while entering guests that aren't saved yet (and right after saving, until the plan reloads).
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(info?.guests_note ?? "");
  useEffect(() => setNote(info?.guests_note ?? ""), [info?.guests_note]);

  const save = (e: FormEvent) => {
    e.preventDefault();
    setGuests.mutate({ date, slot, guests: true, guests_note: note.trim() || null });
  };
  const remove = () => {
    if (info?.guests) setGuests.mutate({ date, slot, guests: false, guests_note: null });
    setOpen(false);
    setNote("");
  };

  if (!info?.guests && !open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="-mb-1 flex w-fit cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-medium text-stone-500 ring-1 ring-stone-200 transition hover:bg-violet-50 hover:text-violet-700 hover:ring-violet-200 dark:ring-stone-700 dark:hover:bg-violet-950/40 dark:hover:text-violet-300"
      >
        <PartyPopper className="size-4" /> We have guests
      </button>
    );
  }
  const saved = Boolean(info?.guests) && note.trim() === (info?.guests_note ?? "");
  return (
    <form
      onSubmit={save}
      className="-mb-1 flex items-center gap-2 rounded-xl bg-violet-50 p-1.5 pl-3 ring-1 ring-violet-200 dark:bg-violet-950/30 dark:ring-violet-800/60"
    >
      <PartyPopper className="size-4 shrink-0 text-violet-600 dark:text-violet-400" />
      <span className="shrink-0 text-sm font-medium text-violet-900 dark:text-violet-200">Guests</span>
      <input
        autoFocus={open}
        value={note}
        maxLength={100}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Who's coming? (optional)"
        aria-label="Who's coming?"
        className="h-8 min-w-0 flex-1 rounded-lg bg-white px-2.5 text-sm outline-none ring-1 ring-violet-200 focus:ring-2 focus:ring-violet-500 dark:bg-stone-900 dark:ring-violet-800"
      />
      <Button type="submit" size="sm" variant="primary" disabled={setGuests.isPending || saved}>
        {saved ? (
          <>
            <Check className="size-4" /> Saved
          </>
        ) : (
          "Save"
        )}
      </Button>
      <button
        type="button"
        onClick={remove}
        disabled={setGuests.isPending}
        aria-label={info?.guests ? "No guests" : "Cancel"}
        title={info?.guests ? "No guests" : "Cancel"}
        className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-violet-700 hover:bg-violet-100 dark:text-violet-300 dark:hover:bg-violet-900/50"
      >
        <X className="size-4" />
      </button>
    </form>
  );
}

function NewMealForm({
  initialName,
  busy,
  importing,
  error,
  onBack,
  onSubmit,
}: {
  initialName: string;
  busy: boolean;
  importing: boolean;
  error: string | null;
  onBack: () => void;
  onSubmit: (name: string, url: string, doImport: boolean) => void;
}) {
  const [name, setName] = useState(initialName);
  const [url, setUrl] = useState("");
  const [doImport, setDoImport] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) onSubmit(name.trim(), url.trim(), doImport);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <label className="block">
        <Label>New meal</Label>
        <Input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="block">
        <Label hint="Optional">Recipe link</Label>
        <Input autoFocus type="url" maxLength={500} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
      </label>
      {url.trim() && (
        <label className="-mt-2 flex cursor-pointer items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={doImport}
            onChange={(e) => setDoImport(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 cursor-pointer accent-brand-600"
          />
          <span>
            Import the recipe from this link
            <span className="block text-xs text-stone-500">Saves ingredients, steps and picture so you can open them here.</span>
          </span>
        </label>
      )}
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">{error}</p>}
      <div className="flex items-center gap-2">
        <Button variant="ghost" onClick={onBack} disabled={busy || importing}>
          Back
        </Button>
        <span className="flex-1" />
        <Button type="submit" variant="primary" disabled={busy || importing || !name.trim()}>
          {importing ? (
            <>
              <Spinner className="size-4" /> Importing recipe…
            </>
          ) : (
            "Add & plan"
          )}
        </Button>
      </div>
    </form>
  );
}
