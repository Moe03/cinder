// A CommonJS functions entry as `firebase init functions` writes it for JavaScript.
"use strict";
const { onCall, onRequest } = require("firebase-functions/v2/https");
const functions = require("firebase-functions/v1");
const { greeting } = require("./lib/greeting");

exports.hello = onRequest((req, res) => {
  res.send(greeting(req.query.name));
});
exports.add = onCall((request) => request.data.a + request.data.b);
exports.legacy = functions.https.onCall((data) => ({ echo: data }));
exports.thisIsExports = this === module.exports;
