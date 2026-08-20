FROM node:22-alpine
WORKDIR /app

# No dependencies (package.json has none by design - stdlib only),
# so there's nothing for npm to install.
COPY package.json ./
COPY index.js ./

EXPOSE 9101
CMD ["node", "index.js"]
