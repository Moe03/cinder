// The Google Cloud and Firebase CLI commands of a live migration, as text. `cinder migrate` never runs them: it
// prints them with the project's own names filled in, you run them (or hand them to whoever owns the project), and
// the next step reads what they produced. Every command is safe to read before running; destructive ones (finish)
// say so.

import type { MigrateConfig } from "./config";

export interface CommandBlock {
  title: string;
  /** Why, in one or two lines. */
  why: string;
  commands: string[];
}

const q = (s: string) => (/^[A-Za-z0-9_./:@=,+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export function names(c: MigrateConfig) {
  const p = c.project;
  const db = c.database;
  return {
    p,
    db,
    topic: `projects/${p}/topics/${c.gcp.topic}`,
    dlqTopic: `projects/${p}/topics/${c.gcp.topic}-dlq`,
    subApply: `projects/${p}/subscriptions/cinder-apply`,
    subObserve: `projects/${p}/subscriptions/cinder-observe`,
    subDlq: `projects/${p}/subscriptions/cinder-dlq`,
    relaySa: `cinder-relay@${p}.iam.gserviceaccount.com`,
    triggerSa: `cinder-eventarc@${p}.iam.gserviceaccount.com`,
    consumerSa: `cinder-sync@${p}.iam.gserviceaccount.com`,
    trigger: "cinder-firestore-written",
  };
}

export function provisionCommands(c: MigrateConfig, relayDir: string): CommandBlock[] {
  const n = names(c);
  const r = c.gcp.region;
  return [
    {
      title: "APIs",
      why: "Firestore export, Pub/Sub, Eventarc and Cloud Run for the live copy.",
      commands: [`gcloud services enable firestore.googleapis.com pubsub.googleapis.com eventarc.googleapis.com run.googleapis.com cloudbuild.googleapis.com --project ${n.p}`],
    },
    {
      title: "Export bucket",
      why: "The managed Firestore export lands here before you download it.",
      commands: [`gcloud storage buckets create ${c.gcp.exportBucket} --project ${n.p} --location ${r} --uniform-bucket-level-access`],
    },
    {
      title: "Change feed topic and subscriptions",
      why: "Eventarc -> relay -> this topic; the consumer applies from cinder-apply and observes from cinder-observe.",
      commands: [
        `gcloud pubsub topics create ${c.gcp.topic} --project ${n.p}`,
        `gcloud pubsub topics create ${c.gcp.topic}-dlq --project ${n.p}`,
        `gcloud pubsub subscriptions create cinder-apply --topic ${c.gcp.topic} --project ${n.p} --ack-deadline 60 --message-retention-duration 7d --dead-letter-topic ${c.gcp.topic}-dlq --max-delivery-attempts 20`,
        `gcloud pubsub subscriptions create cinder-observe --topic ${c.gcp.topic} --project ${n.p} --ack-deadline 60 --message-retention-duration 1d`,
        `gcloud pubsub subscriptions create cinder-dlq --topic ${c.gcp.topic}-dlq --project ${n.p} --message-retention-duration 7d`,
      ],
    },
    {
      title: "Service accounts",
      why: "The relay may only publish to the topic; Eventarc may only invoke the relay; the consumer only reads.",
      commands: [
        `gcloud iam service-accounts create cinder-relay --project ${n.p}`,
        `gcloud iam service-accounts create cinder-eventarc --project ${n.p}`,
        `gcloud iam service-accounts create cinder-sync --project ${n.p}`,
        `gcloud pubsub topics add-iam-policy-binding ${c.gcp.topic} --project ${n.p} --member serviceAccount:${n.relaySa} --role roles/pubsub.publisher`,
        `gcloud pubsub subscriptions add-iam-policy-binding cinder-apply --project ${n.p} --member serviceAccount:${n.consumerSa} --role roles/pubsub.subscriber`,
        `gcloud pubsub subscriptions add-iam-policy-binding cinder-observe --project ${n.p} --member serviceAccount:${n.consumerSa} --role roles/pubsub.subscriber`,
        `gcloud pubsub subscriptions add-iam-policy-binding cinder-dlq --project ${n.p} --member serviceAccount:${n.consumerSa} --role roles/pubsub.subscriber`,
        `gcloud projects add-iam-policy-binding ${n.p} --member serviceAccount:${n.consumerSa} --role roles/datastore.viewer`,
        `gcloud projects add-iam-policy-binding ${n.p} --member serviceAccount:${n.consumerSa} --role roles/monitoring.viewer`,
        `gcloud projects add-iam-policy-binding ${n.p} --member serviceAccount:${n.triggerSa} --role roles/eventarc.eventReceiver`,
      ],
    },
    {
      title: "Relay on Cloud Run",
      why: "Republishes each Firestore change event to the topic. Never deploy it with --allow-unauthenticated.",
      commands: [
        `gcloud run deploy ${c.gcp.relayService} --source ${q(relayDir)} --project ${n.p} --region ${r} --no-allow-unauthenticated --service-account ${n.relaySa} --set-env-vars ${q(`CINDER_RELAY_TOPIC=${n.topic},CINDER_RELAY_SOURCE=projects/${n.p}/databases/${n.db}`)}`,
        `gcloud run services add-iam-policy-binding ${c.gcp.relayService} --project ${n.p} --region ${r} --member serviceAccount:${n.triggerSa} --role roles/run.invoker`,
      ],
    },
    {
      title: "Eventarc trigger",
      why: "Every document write of the database goes to the relay.",
      commands: [
        `gcloud eventarc triggers create ${n.trigger} --project ${n.p} --location ${c.gcp.firestoreLocation} --destination-run-service ${c.gcp.relayService} --destination-run-region ${r} --event-filters type=google.cloud.firestore.document.v1.written --event-filters ${q(`database=${n.db}`)} --event-data-content-type application/protobuf --service-account ${n.triggerSa}`,
      ],
    },
    {
      title: "Consumer key",
      why: "The live copy (cinder-sync consumer) reads Pub/Sub and Firestore with this key. Keep it where only the consumer can read it.",
      commands: [`gcloud iam service-accounts keys create /etc/cinder/sync-key.json --iam-account ${n.consumerSa} --project ${n.p}`],
    },
  ];
}

export function exportCommands(c: MigrateConfig, stamp: string, localDir: string): CommandBlock[] {
  const prefix = `${c.gcp.exportBucket}/cinder-export-${stamp}`;
  return [
    {
      title: "Managed export",
      why: "A consistent snapshot of every collection, including ones the API cannot list. Write down the time you start it.",
      commands: [
        `date -u +%Y-%m-%dT%H:%M:%SZ   # the snapshot time: pass it as --snapshot-time below`,
        `gcloud firestore export ${prefix} --project ${c.project} --database ${q(c.database)}`,
      ],
    },
    {
      title: "Download",
      why: "The backfill reads the export files locally.",
      commands: [`mkdir -p ${q(localDir)}`, `gcloud storage cp -r ${prefix} ${q(localDir)}`],
    },
    {
      title: "Record it",
      why: "Tells cinder migrate where the export is.",
      commands: [`cinder migrate export --dir ${q(`${localDir}/cinder-export-${stamp}`)} --snapshot-time <the time from the first command>`],
    },
  ];
}

export function authCommands(c: MigrateConfig, usersFile: string, configFile: string): CommandBlock[] {
  return [
    {
      title: "Export users",
      why: "Users with their password hashes and salts. The file holds personal data: keep it off shared machines and delete it when done.",
      commands: [`firebase auth:export ${q(usersFile)} --format=json --project ${c.project}`],
    },
    {
      title: "Password hash parameters",
      why: "The scrypt signer key, salt separator, rounds and memory cost, so imported users keep their passwords. The signer key is a secret.",
      commands: [
        `curl -sf -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "x-goog-user-project: ${c.project}" https://identitytoolkit.googleapis.com/admin/v2/projects/${c.project}/config > ${q(configFile)}`,
        `chmod 600 ${q(configFile)}`,
        `# or copy them from the Firebase console: Authentication > Users > menu > Password hash parameters, into ${configFile}`,
      ],
    },
    {
      title: "Import",
      why: "Runs the import with both files.",
      commands: [`cinder migrate auth --users ${q(usersFile)} --hash-config ${q(configFile)}`],
    },
  ];
}

export function teardownCommands(c: MigrateConfig): CommandBlock[] {
  const n = names(c);
  const r = c.gcp.region;
  return [
    {
      title: "Stop the live copy",
      why: "Stop cinder-sync consumer first, then remove what fed it.",
      commands: [
        `gcloud eventarc triggers delete ${n.trigger} --project ${n.p} --location ${c.gcp.firestoreLocation}`,
        `gcloud run services delete ${c.gcp.relayService} --project ${n.p} --region ${r}`,
        `gcloud pubsub subscriptions delete cinder-apply cinder-observe cinder-dlq --project ${n.p}`,
        `gcloud pubsub topics delete ${c.gcp.topic} ${c.gcp.topic}-dlq --project ${n.p}`,
      ],
    },
    {
      title: "Service accounts and keys",
      why: "Delete the consumer key file on the consumer host too.",
      commands: [
        `gcloud iam service-accounts delete ${n.relaySa} --project ${n.p}`,
        `gcloud iam service-accounts delete ${n.triggerSa} --project ${n.p}`,
        `gcloud iam service-accounts delete ${n.consumerSa} --project ${n.p}`,
      ],
    },
    {
      title: "Export bucket (deletes the export)",
      why: "Only once you no longer want the snapshot as a backup.",
      commands: [`gcloud storage rm -r ${c.gcp.exportBucket}`],
    },
  ];
}

export function formatBlocks(blocks: CommandBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    out.push(`  # ${b.title}: ${b.why}`);
    for (const cmd of b.commands) out.push(`  ${cmd}`);
    out.push("");
  }
  return out.join("\n");
}
