// Config module for the `cinder-storage serve` test: only "Bearer good-user" may use client routes.
export default {
  handler: {
    authorize: async ({ request }: { request: Request }) => request.headers.get("authorization") === "Bearer good-user",
  },
};
