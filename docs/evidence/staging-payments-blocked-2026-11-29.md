# Staging payment experiment — blocked (29 November 2026)

Preflight verification timestamp: 2026-11-28 20:00:08 UTC / 2026-11-29 01:30:08 IST.

Commands and outputs:

```powershell
aws rds describe-db-instances --region ap-southeast-2 --query 'DBInstances[].DBInstanceIdentifier' --output json
[]

aws ecs describe-task-definition --task-definition crm-staging-backend --region ap-southeast-2 --query 'taskDefinition.containerDefinitions[0].{environmentNames:environment[*].name,secretNames:secrets[*].name}' --output json
{"environmentNames":["PORT"],"secretNames":null}
```

No Razorpay API request or payment-link HTTP request was made on staging. There is no staging database, and the current task definition has no payment or database secrets, so a payment could not be recorded. The local `.env` key ID was checked without displaying it and starts with `rzp_test_`; its validity has not been verified with Razorpay. After infrastructure approval and deployment, load the test-mode values into Secrets Manager, complete one test payment through Razorpay's test checkout, and replay its webhook.

No database query was possible: RDS discovery returned no instances.
