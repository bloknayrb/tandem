import { closeWaysOut } from "./no-network";

// Its own module: imports run before the rest of the file that names them.
closeWaysOut(self);
closeWaysOut(self.navigator, ["serviceWorker"]);
