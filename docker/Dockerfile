FROM node:22.23.3-bookworm@sha256:69a5713e7f4997e96d579aafd78734810e0dac0dd5ee4621d72c27a2891a4088

RUN apt-get update && apt-get install -y default-mysql-client && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/fwcloud/api
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build
RUN rm -rf .github .gitignore .DS_Store .vscode tests

COPY docker/env.default .env.default
COPY docker/run.sh run.sh
COPY docker/wait-for-it/wait-for-it.sh wait-for-it.sh
RUN chmod u+x run.sh && chmod u+x wait-for-it.sh

CMD ["sh", "-c", "./run.sh"]
