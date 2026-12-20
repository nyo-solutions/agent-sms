# bitwarden-field function: Node 22 Lambda base image (it includes the AWS SDK v3) plus the Bitwarden CLI.
FROM public.ecr.aws/lambda/nodejs:22
RUN npm install -g --no-fund --no-audit @bitwarden/cli@2026.11.1 && bw --version
COPY index.mjs vault.mjs ${LAMBDA_TASK_ROOT}/
CMD ["index.handler"]
