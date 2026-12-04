import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export function QueueDetail<T extends { id: string }>({
  items,
  label,
  describe,
  render,
}: {
  items: T[];
  label: string;
  describe: (row: T) => string;
  render: (row: T) => ReactNode;
}) {
  const [selected, select] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null),
    list = useRef<HTMLDivElement>(null),
    detail = useRef<HTMLDivElement>(null);
  const current = items.find((row) => row.id === selected);
  useLayoutEffect(() => {
    if (current) detail.current?.focus();
  }, [current?.id]);
  useEffect(() => {
    if (selected && !current) {
      select(null);
      list.current?.focus();
    }
  }, [selected, current]);
  function back() {
    select(null);
    requestAnimationFrame(() =>
      trigger.current?.isConnected
        ? trigger.current.focus()
        : list.current?.focus(),
    );
  }
  return (
    <div className="library-split" data-detail={Boolean(current)}>
      <div
        className="library-list"
        role="group"
        aria-label={label}
        tabIndex={-1}
        ref={list}
      >
        {items.map((item) => (
          <button
            type="button"
            key={item.id}
            aria-expanded={item.id === selected}
            onClick={(event) => {
              trigger.current = event.currentTarget;
              select(item.id);
            }}
          >
            <strong>{describe(item)}</strong>
            <small>{item.id.slice(0, 8)}</small>
          </button>
        ))}
      </div>
      {current ? (
        <div className="library-detail" tabIndex={-1} ref={detail}>
          <button onClick={back}>Back to results</button>
          <ul className="review-list">{render(current)}</ul>
        </div>
      ) : null}
    </div>
  );
}
