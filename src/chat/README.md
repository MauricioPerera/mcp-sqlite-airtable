# Chat privado

ChatManager conserva canales, membresías, mensajes, versiones y entregas en tablas internas separadas del log genérico. Las credenciales originales gobiernan los tickets y los callbacks; sus posiciones de eventos son opacas por identidad y canal, y la paginación de mensajes usa ordinales por canal. Node publica el transporte HTTP y sus herramientas; Worker omite esta superficie.

El chat concurrente se conserva al aplicar las correcciones EGM. Ver el inventario generado y el informe de resolución para las pruebas y migraciones.
