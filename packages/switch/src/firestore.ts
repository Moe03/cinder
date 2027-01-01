// `firebase-admin/firestore`, switched. Every class and helper is the REAL firebase-admin one; only the
// functions that hand out a Firestore instance (getFirestore, initializeFirestore) choose the backend.
// See README.md for modes.

import { realFirestore } from "./real/firestore";
import type * as T from "./real/firestore";
import { getFirestoreSwitch, initializeFirestoreSwitch } from "./lib/entry";

const R = realFirestore();

export const __cinderSwitch = true;

export const getFirestore: typeof R.getFirestore = getFirestoreSwitch as any;
export const initializeFirestore: typeof R.initializeFirestore = initializeFirestoreSwitch as any;

export const AggregateField = R.AggregateField;
export const AggregateQuery = R.AggregateQuery;
export const AggregateQuerySnapshot = R.AggregateQuerySnapshot;
export const BulkWriter = R.BulkWriter;
export const BundleBuilder = R.BundleBuilder;
export const CollectionGroup = R.CollectionGroup;
export const CollectionReference = R.CollectionReference;
export const DocumentReference = R.DocumentReference;
export const DocumentSnapshot = R.DocumentSnapshot;
export const FieldPath = R.FieldPath;
export const FieldValue = R.FieldValue;
export const Filter = R.Filter;
export const Firestore = R.Firestore;
export const GeoPoint = R.GeoPoint;
export const GrpcStatus = R.GrpcStatus;
export const Query = R.Query;
export const QueryDocumentSnapshot = R.QueryDocumentSnapshot;
export const QueryPartition = R.QueryPartition;
export const QuerySnapshot = R.QuerySnapshot;
export const Timestamp = R.Timestamp;
export const Transaction = R.Transaction;
export const WriteBatch = R.WriteBatch;
export const WriteResult = R.WriteResult;
export const setLogFunction = R.setLogFunction;
export const FirebaseFirestoreError = (R as any).FirebaseFirestoreError;
export const v1 = (R as any).v1;

// Type meanings of the class names above (`let db: Firestore`, `x: Timestamp`).
export type AggregateField<V> = T.AggregateField<V>;
export type AggregateQuery<A extends T.AggregateSpec, M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.AggregateQuery<A, M, D>;
export type AggregateQuerySnapshot<A extends T.AggregateSpec, M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.AggregateQuerySnapshot<A, M, D>;
export type BulkWriter = T.BulkWriter;
export type BundleBuilder = T.BundleBuilder;
export type CollectionGroup<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.CollectionGroup<M, D>;
export type CollectionReference<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.CollectionReference<M, D>;
export type DocumentReference<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.DocumentReference<M, D>;
export type DocumentSnapshot<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.DocumentSnapshot<M, D>;
export type FieldPath = T.FieldPath;
export type FieldValue = T.FieldValue;
export type Filter = T.Filter;
export type Firestore = T.Firestore;
export type GeoPoint = T.GeoPoint;
export type Query<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.Query<M, D>;
export type QueryDocumentSnapshot<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.QueryDocumentSnapshot<M, D>;
export type QueryPartition<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.QueryPartition<M, D>;
export type QuerySnapshot<M = T.DocumentData, D extends T.DocumentData = T.DocumentData> = T.QuerySnapshot<M, D>;
export type Timestamp = T.Timestamp;
export type Transaction = T.Transaction;
export type WriteBatch = T.WriteBatch;
export type WriteResult = T.WriteResult;

// Interfaces and aliases (DocumentData, SetOptions, UpdateData, WhereFilterOp, ...).
export type * from "./real/firestore";

