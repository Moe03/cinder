// Hooks shaped like `react-firebase-hooks/firestore` (v5), for @cinderdb/web.
// Same names, return tuples, options and loading/error semantics:
// - loading starts true, becomes false on the first value or error;
// - a null/undefined ref or query gives [undefined, false, undefined];
// - a ref/query that is equal (refEqual/queryEqual) to the previous render's is reused,
//   so inline `useCollection(query(collection(db, ...), where(...)))` does not resubscribe.

import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import {
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  FirestoreError,
  Query,
  QuerySnapshot,
  SnapshotListenOptions,
  SnapshotOptions,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  onSnapshot,
  queryEqual,
  refEqual,
} from "@cinderdb/web";

export type Options = { snapshotListenOptions?: SnapshotListenOptions };
export type IDOptions<T> = { snapshotOptions?: SnapshotOptions; __t?: T };
export type InitialValueOptions<T> = { initialValue?: T };
export type DataOptions<T> = Options & IDOptions<T>;
export type GetOptions = { source?: "default" | "server" | "cache" };
export type OnceOptions = { getOptions?: GetOptions };
export type OnceDataOptions<T> = OnceOptions & IDOptions<T>;

export type LoadingHook<T, E> = [T | undefined, boolean, E | undefined];
export type CollectionHook<T = DocumentData> = LoadingHook<QuerySnapshot<T>, FirestoreError>;
export type CollectionOnceHook<T = DocumentData> = [...CollectionHook<T>, () => Promise<void>];
export type CollectionDataHook<T = DocumentData> = [...LoadingHook<T[], FirestoreError>, QuerySnapshot<T> | undefined];
export type CollectionDataOnceHook<T = DocumentData> = [...CollectionDataHook<T>, () => Promise<void>];
export type DocumentHook<T = DocumentData> = LoadingHook<DocumentSnapshot<T>, FirestoreError>;
export type DocumentOnceHook<T = DocumentData> = [...DocumentHook<T>, () => Promise<void>];
export type DocumentDataHook<T = DocumentData> = [...LoadingHook<T, FirestoreError>, DocumentSnapshot<T> | undefined];
export type DocumentDataOnceHook<T = DocumentData> = [...DocumentDataHook<T>, () => Promise<void>];

// ---------------------------------------------------------------------------
// Internal state helpers
// ---------------------------------------------------------------------------

type State<V> = { loading: boolean; value: V | undefined; error: FirestoreError | undefined };
type Action<V> = { type: "value"; value: V | undefined } | { type: "error"; error: FirestoreError } | { type: "reset"; defaultValue?: V };

function initial<V>(defaultValue?: V): State<V> {
  return { loading: defaultValue === undefined || defaultValue === null, value: defaultValue, error: undefined };
}

function reducer<V>(state: State<V>, action: Action<V>): State<V> {
  switch (action.type) {
    case "error":
      return { ...state, error: action.error, loading: false, value: undefined };
    case "reset":
      return initial(action.defaultValue);
    case "value":
      return { ...state, error: undefined, loading: false, value: action.value };
  }
}

function useLoadingValue<V>() {
  const [state, dispatch] = useReducer(reducer as (s: State<V>, a: Action<V>) => State<V>, undefined, () => initial<V>());
  const reset = useCallback(() => dispatch({ type: "reset" }), []);
  const setError = useCallback((error: FirestoreError) => dispatch({ type: "error", error }), []);
  const setValue = useCallback((value: V | undefined) => dispatch({ type: "value", value }), []);
  return { ...state, reset, setError, setValue };
}

/**
 * Keeps the previous ref/query object while the new one is equal, and calls onChange
 * (reset to loading) when it really changes.
 */
function useComparatorRef<V>(value: V | null | undefined, isEqual: (a: V, b: V) => boolean, onChange?: () => void) {
  const ref = useRef<V | null | undefined>(value);
  const same = (a: V | null | undefined, b: V | null | undefined) => (!a && !b) || (!!a && !!b && isEqual(a, b));
  useEffect(() => {
    if (!same(value, ref.current)) {
      ref.current = value;
      onChange?.();
    }
  });
  return ref;
}

function useIsMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

const isQueryEqual = (a: Query<any>, b: Query<any>) => queryEqual(a, b);
const isRefEqual = (a: DocumentReference<any>, b: DocumentReference<any>) => refEqual(a, b);

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------

export function useCollection<T = DocumentData>(query?: Query<T> | null, options?: Options): CollectionHook<T> {
  const { error, loading, reset, setError, setValue, value } = useLoadingValue<QuerySnapshot<T>>();
  const ref = useComparatorRef(query, isQueryEqual, reset);
  const listenOpts = options?.snapshotListenOptions;
  useEffect(() => {
    const q = ref.current;
    if (!q) {
      setValue(undefined);
      return;
    }
    let unsubscribe: () => void;
    try {
      unsubscribe = listenOpts ? onSnapshot(q, listenOpts, setValue, setError) : onSnapshot(q, setValue, setError);
    } catch (e) {
      setError(e as FirestoreError);
      return;
    }
    return () => unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref.current]);
  return [value, loading, error];
}

function getDocsFn(options?: GetOptions) {
  switch (options?.source) {
    case "cache":
      return getDocsFromCache;
    case "server":
      return getDocsFromServer;
    default:
      return getDocs;
  }
}

export function useCollectionOnce<T = DocumentData>(
  query?: Query<T> | null,
  options?: OnceOptions
): [QuerySnapshot<T> | undefined, boolean, FirestoreError | undefined, () => Promise<void>] {
  const { error, loading, reset, setError, setValue, value } = useLoadingValue<QuerySnapshot<T>>();
  const mounted = useIsMounted();
  const ref = useComparatorRef(query, isQueryEqual, reset);
  const loadData = useCallback(
    async (q: Query<T> | null | undefined, opts?: OnceOptions) => {
      if (!q) {
        setValue(undefined);
        return;
      }
      try {
        const result = await getDocsFn(opts?.getOptions)(q);
        if (mounted.current) setValue(result);
      } catch (e) {
        if (mounted.current) setError(e as FirestoreError);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reloadData = useCallback(() => loadData(ref.current, options), [loadData, ref.current]);
  useEffect(() => {
    void loadData(ref.current, options);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref.current]);
  return [value, loading, error, reloadData];
}

function useValuesFromSnapshots<T>(snapshots: QuerySnapshot<T> | undefined, options?: SnapshotOptions, initialValue?: T[]): T[] | undefined {
  return useMemo(
    () => snapshots?.docs.map((d) => d.data(options)) ?? initialValue,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshots, options]
  );
}

export function useCollectionData<T = DocumentData>(
  query?: Query<T> | null,
  options?: Options & IDOptions<T> & InitialValueOptions<T[]>
): CollectionDataHook<T> {
  const [snapshots, loading, error] = useCollection<T>(query, options);
  const values = useValuesFromSnapshots(snapshots, options?.snapshotOptions, options?.initialValue);
  return [values, loading, error, snapshots];
}

export function useCollectionDataOnce<T = DocumentData>(
  query?: Query<T> | null,
  options?: OnceOptions & IDOptions<T> & InitialValueOptions<T[]>
): CollectionDataOnceHook<T> {
  const [snapshots, loading, error, reloadData] = useCollectionOnce<T>(query, options);
  const values = useValuesFromSnapshots(snapshots, options?.snapshotOptions, options?.initialValue);
  return [values, loading, error, snapshots, reloadData];
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export function useDocument<T = DocumentData>(docRef?: DocumentReference<T> | null, options?: Options): DocumentHook<T> {
  const { error, loading, reset, setError, setValue, value } = useLoadingValue<DocumentSnapshot<T>>();
  const ref = useComparatorRef(docRef, isRefEqual, reset);
  const listenOpts = options?.snapshotListenOptions;
  useEffect(() => {
    const r = ref.current;
    if (!r) {
      setValue(undefined);
      return;
    }
    let unsubscribe: () => void;
    try {
      unsubscribe = listenOpts ? onSnapshot(r, listenOpts, setValue, setError) : onSnapshot(r, setValue, setError);
    } catch (e) {
      setError(e as FirestoreError);
      return;
    }
    return () => unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref.current]);
  return [value, loading, error];
}

function getDocFn(options?: GetOptions) {
  switch (options?.source) {
    case "cache":
      return getDocFromCache;
    case "server":
      return getDocFromServer;
    default:
      return getDoc;
  }
}

export function useDocumentOnce<T = DocumentData>(
  docRef?: DocumentReference<T> | null,
  options?: OnceOptions
): [DocumentSnapshot<T> | undefined, boolean, FirestoreError | undefined, () => Promise<void>] {
  const { error, loading, reset, setError, setValue, value } = useLoadingValue<DocumentSnapshot<T>>();
  const mounted = useIsMounted();
  const ref = useComparatorRef(docRef, isRefEqual, reset);
  const loadData = useCallback(
    async (reference: DocumentReference<T> | null | undefined, opts?: OnceOptions) => {
      if (!reference) {
        setValue(undefined);
        return;
      }
      try {
        const result = await getDocFn(opts?.getOptions)(reference);
        if (mounted.current) setValue(result);
      } catch (e) {
        if (mounted.current) setError(e as FirestoreError);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reloadData = useCallback(() => loadData(ref.current, options), [loadData, ref.current]);
  useEffect(() => {
    if (!ref.current) {
      setValue(undefined);
      return;
    }
    void loadData(ref.current, options);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref.current]);
  return [value, loading, error, reloadData];
}

function useValueFromSnapshot<T>(snapshot: DocumentSnapshot<T> | undefined, options?: SnapshotOptions, initialValue?: T): T | undefined {
  return useMemo(
    () => snapshot?.data(options) ?? initialValue,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, options, initialValue]
  );
}

export function useDocumentData<T = DocumentData>(
  docRef?: DocumentReference<T> | null,
  options?: Options & IDOptions<T> & InitialValueOptions<T>
): DocumentDataHook<T> {
  const [snapshot, loading, error] = useDocument<T>(docRef, options);
  const value = useValueFromSnapshot(snapshot, options?.snapshotOptions, options?.initialValue);
  return [value, loading, error, snapshot];
}

export function useDocumentDataOnce<T = DocumentData>(
  docRef?: DocumentReference<T> | null,
  options?: OnceOptions & IDOptions<T> & InitialValueOptions<T>
): DocumentDataOnceHook<T> {
  const [snapshot, loading, error, reloadData] = useDocumentOnce<T>(docRef, options);
  const value = useValueFromSnapshot(snapshot, options?.snapshotOptions, options?.initialValue);
  return [value, loading, error, snapshot, reloadData];
}
