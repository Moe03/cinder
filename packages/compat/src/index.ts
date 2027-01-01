/**
 * `firebase/compat` for cinder: the `firebase` namespace with Firestore, Auth and Storage registered.
 *
 *   import firebase from "firebase/compat";   ->  import firebase from "@cinderdb/compat";
 *
 * To load only some services, import `@cinderdb/compat/app` and then the service modules you use.
 */
import firebase from "./app";
import "./firestore";
import "./auth";
import "./storage";

export { firebase, getModularInstance } from "./app";
export type { FirebaseApp, FirebaseOptions } from "./app";
export default firebase;
