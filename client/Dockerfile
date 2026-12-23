FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# VITE_API_URL is deliberately unset: the bundle calls its own origin and nginx proxies
# /api and /v1 to the api, so one image works in every environment.
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.27-alpine
# Rendered at start by the image's envsubst templates (only TRUSTED_PROXY_* variables are substituted).
ENV NGINX_ENVSUBST_FILTER=^TRUSTED_PROXY_ TRUSTED_PROXY_CIDR=127.0.0.1/32
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
