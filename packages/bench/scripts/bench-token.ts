// Token hook for the local bench server, which accepts any token as a user id: one synthetic user per connection.
// Use your own module with --token-module to sign in test users against your auth service.
export default (conn: number) => `bench-user-${conn}`;
