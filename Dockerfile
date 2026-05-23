FROM nginx:1.25-alpine

# Copiamos los archivos estáticos al directorio que sirve Nginx por defecto
COPY ./src /usr/share/nginx/html

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
