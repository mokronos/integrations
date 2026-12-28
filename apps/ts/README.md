# @integragents/client

TypeScript client for a gateway's delegated API. It resolves a gateway
connection, sends authenticated requests, and decodes the response; connection
selection and authorization remain in the gateway.

The request and response contracts are the Effect Schemas in
`@integragents/contracts`. Responses are decoded at the HTTP boundary;
methods never return an unvalidated generic JSON object.

Browser applications can import `makeGatewayClient` from
`@integragents/client/client`. This entry point contains HTTP calls and
schemas; local filesystem configuration is exported separately by the package root.
